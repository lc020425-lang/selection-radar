import { z } from 'zod';
import { isoDateTime, platformSchema, siteSchema } from './common';

// ====================================================================== 联网搜索插件枚举

export const WEB_SEARCH_PLUGIN_IDS = [
  'auto_detect',
  'none',
  'openai_web_search',
  'openrouter_online',
  'gemini_google_search',
  'qwen_enable_search',
  'kimi_builtin_search',
  'glm_web_search',
  'perplexity_sonar',
  'tavily_external',
  'custom_json',
] as const;

export const webSearchPluginSchema = z.enum(WEB_SEARCH_PLUGIN_IDS);
export type WebSearchPluginId = z.infer<typeof webSearchPluginSchema>;

export interface WebSearchPluginMeta {
  id: WebSearchPluginId;
  label: string;
  desc: string;
}

export const WEB_SEARCH_PLUGINS_META: readonly WebSearchPluginMeta[] = [
  {
    id: 'auto_detect',
    label: '智能自动匹配（推荐）',
    desc: '按模型名与接口域名自动匹配原生联网协议（OpenAI / Gemini / 千问 / Kimi / GLM / OpenRouter / Sonar），中转站不识别扩展字段时自动降级重试。',
  },
  {
    id: 'openai_web_search',
    label: 'OpenAI 原生联网 (web_search_options)',
    desc: '注入 web_search_options 并兼容 *-search-preview 模型，自动提取 annotations 中的网页引用。',
  },
  {
    id: 'openrouter_online',
    label: 'OpenRouter / NewAPI 联网插件 (plugins: web)',
    desc: '注入 plugins: [{ id: "web" }]，兼容 OpenRouter 与主流聚合中转站的原生联网开关。',
  },
  {
    id: 'gemini_google_search',
    label: 'Gemini 原生 Google Search Grounding',
    desc: '针对 Gemini OpenAI 兼容接口注入 google_search 工具并提取 Grounding 网页来源。',
  },
  {
    id: 'qwen_enable_search',
    label: '通义千问 / 阿里百炼原生联网 (enable_search)',
    desc: '注入 enable_search: true 与 search_options.forced_search，自动提取 search_info 引用。',
  },
  {
    id: 'kimi_builtin_search',
    label: 'Moonshot Kimi 原生联网 ($web_search)',
    desc: '注入 builtin_function $web_search 并自动完成 Kimi 两段式联网工具回传握手。',
  },
  {
    id: 'glm_web_search',
    label: '智谱 GLM 原生联网 (tools.web_search)',
    desc: '注入智谱 web_search 工具（search_result: true），自动提取顶层 web_search 网页列表。',
  },
  {
    id: 'perplexity_sonar',
    label: 'Perplexity / Sonar 原生联网',
    desc: '适用于自带实时搜索的 Sonar 系列模型，直接提取响应中的 citations 来源链接。',
  },
  {
    id: 'tavily_external',
    label: '外挂 Tavily 全网搜索插件（适配无原生联网模型）',
    desc: '适用于裸 DeepSeek / 本地模型：先通过 Tavily 搜索 Amazon、TikTok/Reddit 与行情网页，再交给大模型分析。',
  },
  {
    id: 'custom_json',
    label: '自定义中转站联网参数 (Custom JSON)',
    desc: '自定义一段合并进 Chat Completions 请求体的 JSON（例如 {"enable_internet": true}），适配任意私有中转站。',
  },
  {
    id: 'none',
    label: '关闭联网搜索（仅库内数据分析）',
    desc: '不发起外部全网搜索，仅基于数据库内已采集的商品指标与估算规则做分析。',
  },
];

// ====================================================================== AI 配置契约

export const aiConfigResponseSchema = z.object({
  enabled: z.boolean(),
  baseUrl: z.string(),
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  model: z.string(),
  embeddingModel: z.string(),
  searchPlugin: webSearchPluginSchema,
  hasSearchApiKey: z.boolean(),
  searchApiKeyMasked: z.string().nullable(),
  customSearchJson: z.string(),
  cacheDays: z.number().int().min(1).max(90),
});
export type AiConfigResponse = z.infer<typeof aiConfigResponseSchema>;

export const aiConfigUpdateSchema = z.object({
  enabled: z.boolean().default(true),
  baseUrl: z.string().trim().min(1).max(500),
  /** 留空或传 undefined 保持原密钥不变；传空且 clearApiKey=true 时清除 */
  apiKey: z.string().trim().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  model: z.string().trim().min(1).max(160),
  embeddingModel: z.string().trim().max(160).default(''),
  searchPlugin: webSearchPluginSchema.default('auto_detect'),
  searchApiKey: z.string().trim().max(500).optional(),
  clearSearchApiKey: z.boolean().optional(),
  customSearchJson: z.string().trim().max(2000).default(''),
  cacheDays: z.number().int().min(1).max(90).default(7),
});
export type AiConfigUpdate = z.input<typeof aiConfigUpdateSchema>;

export const aiTestRequestSchema = aiConfigUpdateSchema.partial().extend({
  testWebSearch: z.boolean().default(true),
});
export type AiTestRequest = z.input<typeof aiTestRequestSchema>;

export const aiCitationSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string().nullable().optional(),
  domain: z.string().nullable().optional(),
});
export type AiCitation = z.infer<typeof aiCitationSchema>;

export const aiTestResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int(),
  model: z.string(),
  resolvedPlugin: z.string(),
  replyPreview: z.string(),
  citations: z.array(aiCitationSchema),
});
export type AiTestResponse = z.infer<typeof aiTestResponseSchema>;

// ====================================================================== 单品 AI 画像与全网情报契约

export const productAiProfileSchema = z.object({
  productId: z.number().int(),
  canonicalName: z.string(),
  canonicalNameZh: z.string().nullable(),
  categoryStd: z.string().nullable(),
  searchQueries: z.object({
    global: z.array(z.string()).default([]),
    amazon: z.string().nullable().optional(),
    social: z.string().nullable().optional(),
    supply1688: z.array(z.string()).default([]),
  }),
  attributes: z.object({
    material: z.string().nullable().optional(),
    targetUser: z.string().nullable().optional(),
    useCase: z.string().nullable().optional(),
    sellingPoints: z.array(z.string()).default([]),
    weightGramsEst: z.number().nullable().optional(),
    shippingTier: z.string().nullable().optional(),
    ipRiskLevel: z.enum(['low', 'medium', 'high']).default('low'),
    complianceNotes: z.array(z.string()).default([]),
  }),
  hasEmbedding: z.boolean(),
  modelUsed: z.string().nullable(),
  analyzedAt: isoDateTime,
});
export type ProductAiProfile = z.infer<typeof productAiProfileSchema>;

export const webIntelSnapshotSchema = z.object({
  id: z.number().int(),
  productId: z.number().int().nullable(),
  clusterId: z.number().int().nullable(),
  searchPlugin: z.string(),
  modelUsed: z.string(),
  queriesUsed: z.array(z.string()),
  summaryMd: z.string(),
  marketPrice: z.object({
    amazonPriceRangeUsd: z.string().nullable().optional(),
    independentSiteRangeUsd: z.string().nullable().optional(),
    pricePositioning: z.string().nullable().optional(),
    competitors: z
      .array(
        z.object({
          platform: z.string(),
          title: z.string(),
          priceText: z.string(),
          url: z.string().nullable().optional(),
        }),
      )
      .default([]),
  }),
  socialPainpoints: z.object({
    buzzLevel: z.enum(['high', 'medium', 'low']).nullable().optional(),
    trendSummary: z.string().nullable().optional(),
    painPoints: z.array(z.string()).default([]),
    redesignIdeas: z.array(z.string()).default([]),
  }),
  supply1688: z.object({
    keywords1688: z.array(z.string()).default([]),
    wholesaleRangeCny: z.string().nullable().optional(),
    estimatedSupplyCostCny: z.number().nullable().optional(),
    estimatedShippingCny: z.number().nullable().optional(),
    estimatedMarginRate: z.number().nullable().optional(),
    verdict: z.enum(['strong_buy', 'watch', 'pass']).nullable().optional(),
    verdictReason: z.string().nullable().optional(),
  }),
  citations: z.array(aiCitationSchema),
  fetchedAt: isoDateTime,
  expiresAt: isoDateTime,
});
export type WebIntelSnapshot = z.infer<typeof webIntelSnapshotSchema>;

export const productAiBundleSchema = z.object({
  profile: productAiProfileSchema.nullable(),
  latestIntel: webIntelSnapshotSchema.nullable(),
  similarProducts: z.array(
    z.object({
      id: z.number().int(),
      platform: platformSchema,
      site: siteSchema,
      title: z.string(),
      image: z.string().nullable(),
      priceUsd: z.number().nullable(),
      sales7d: z.number().nullable(),
      similarity: z.number(),
    }),
  ),
});
export type ProductAiBundle = z.infer<typeof productAiBundleSchema>;

// ====================================================================== 同款簇、总览与问答报告契约

export const productClusterSchema = z.object({
  id: z.number().int(),
  canonicalName: z.string(),
  titleZh: z.string(),
  categoryStd: z.string().nullable(),
  platforms: z.array(platformSchema),
  missingPlatforms: z.array(platformSchema),
  productCount: z.number().int(),
  minPriceUsd: z.number().nullable(),
  maxPriceUsd: z.number().nullable(),
  priceSpreadRatio: z.number().nullable(),
  totalSales7d: z.number().int(),
  summary: z.string().nullable(),
  updatedAt: isoDateTime,
  items: z.array(
    z.object({
      id: z.number().int(),
      platform: platformSchema,
      site: siteSchema,
      title: z.string(),
      image: z.string().nullable(),
      url: z.string().nullable(),
      priceUsd: z.number().nullable(),
      sales7d: z.number().nullable(),
      rating: z.number().nullable(),
      similarity: z.number(),
    }),
  ),
});
export type ProductCluster = z.infer<typeof productClusterSchema>;

export const AGENT_ENGINES = ['auto', 'codex_mcp', 'builtin_api'] as const;
export const agentEngineSchema = z.enum(AGENT_ENGINES);
export type AgentEngine = z.infer<typeof agentEngineSchema>;

export const aiToolCallRecordSchema = z.object({
  name: z.string(),
  pack: z.string().nullable().optional(),
  status: z.enum(['ok', 'error']).default('ok'),
  argsSummary: z.string().nullable().optional(),
  resultSummary: z.string().nullable().optional(),
  durationMs: z.number().int().nullable().optional(),
});
export type AiToolCallRecord = z.infer<typeof aiToolCallRecordSchema>;

export const aiReportSchema = z.object({
  id: z.number().int(),
  kind: z.string(),
  title: z.string(),
  prompt: z.string(),
  agentEngine: z.string().default('builtin_api'),
  sessionId: z.string().nullable().optional(),
  webSearchUsed: z.boolean(),
  searchPlugin: z.string().nullable(),
  modelUsed: z.string(),
  answerMd: z.string(),
  toolCalls: z.array(aiToolCallRecordSchema).default([]),
  referencedProducts: z.array(
    z.object({
      id: z.number().int(),
      platform: platformSchema,
      site: siteSchema,
      title: z.string(),
      priceUsd: z.number().nullable(),
      sales7d: z.number().nullable(),
    }),
  ),
  citations: z.array(aiCitationSchema),
  createdAt: isoDateTime,
});
export type AiReport = z.infer<typeof aiReportSchema>;

export const aiStatusOverviewSchema = z.object({
  configured: z.boolean(),
  codexAvailable: z.boolean().default(false),
  codexVersion: z.string().nullable().default(null),
  codexRegisteredMcp: z.boolean().default(false),
  codexModels: z.array(z.string()).default([]),
  defaultCodexModel: z.string().nullable().default(null),
  mcpToolCount: z.number().int().default(0),
  model: z.string(),
  searchPlugin: webSearchPluginSchema,
  totalProducts: z.number().int(),
  profiledProducts: z.number().int(),
  clusterCount: z.number().int(),
  arbitrageClusterCount: z.number().int(),
  intelSnapshotCount: z.number().int(),
  reportCount: z.number().int(),
});
export type AiStatusOverview = z.infer<typeof aiStatusOverviewSchema>;

export const aiOrganizeRequestSchema = z.object({
  limit: z.number().int().min(1).max(100).default(24),
  forceReanalyze: z.boolean().default(false),
});
export type AiOrganizeRequest = z.input<typeof aiOrganizeRequestSchema>;

export const aiAskRequestSchema = z.object({
  prompt: z.string().trim().min(2).max(4000),
  engine: agentEngineSchema.default('auto'),
  codexModel: z.string().trim().max(120).optional(),
  sessionId: z.string().trim().max(160).nullable().optional(),
  enableWebSearch: z.boolean().default(true),
  kind: z.enum(['ask', 'daily_brief', 'arbitrage', 'task_ops']).default('ask'),
});
export type AiAskRequest = z.input<typeof aiAskRequestSchema>;

// ====================================================================== MCP 服务总线与工具注册表契约

export interface McpToolDescriptor {
  name: string;
  pack: 'catalog' | 'shops' | 'workspace' | 'tasks';
  packLabel: string;
  access: 'user' | 'admin';
  title: string;
  description: string;
}

export interface McpWorkbenchStatus {
  codexAvailable: boolean;
  codexVersion: string | null;
  codexMcpBound: boolean;
  mcpEndpointUrl: string;
  codexAddCommand: string;
  tokenMasked: string;
  tools: McpToolDescriptor[];
}
