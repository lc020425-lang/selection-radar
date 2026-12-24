import {
  PLATFORMS,
  type AiAskRequest,
  type AiOrganizeRequest,
  type AiReport,
  type AiStatusOverview,
  type AiTestRequest,
  type AiTestResponse,
  type Platform,
  type ProductAiBundle,
  type ProductAiProfile,
  type ProductCluster,
  type WebIntelSnapshot,
} from '@radar/contracts';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest, notFound } from '../http';
import { recomputeProductCategories } from '../services/categories';
import { loadRates } from '../services/settings';
import { excludedShopProductSql } from '../services/shopIsolation';
import { getToolsForRole } from '../mcp/registry';
import type { McpActor } from '../mcp/types';
import { detectLocalCodex, discoverLocalCodexModels, isCodexMcpBound, runCodexMcpAgent } from './codexAgent';
import { loadAiConfig, resolveRuntimeAiConfig } from './config';
import { callChatWithWebSearch, callEmbeddings } from './searchPlugins';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  const candidates = [fenced, trimmed].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      const start = c.indexOf('{');
      const end = c.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const sub = JSON.parse(c.slice(start, end + 1));
          if (sub && typeof sub === 'object' && !Array.isArray(sub)) return sub as Record<string, unknown>;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return null;
}

function cosineSim(a: number[] | null | undefined, b: number[] | null | undefined): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

const STOP_WORDS = new Set([
  'for', 'with', 'and', 'the', 'new', 'set', 'pcs', 'pack', 'of', 'in', 'to', 'on', 'by', 'up', 'pro', 'plus', 'portable', 'mini', 'home',
]);

function tokenSet(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)),
  );
}

function textSimilarity(nameA: string, nameB: string): number {
  const ta = tokenSet(nameA);
  const tb = tokenSet(nameB);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union > 0 ? inter / union : 0;
}

function finiteNum(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const cleaned = val.trim();
    if (!cleaned) return null;
    // 支持 "¥18.5"、"$22" 或区间 "15.5 - 21.0"（取均值）
    const range = cleaned.match(/(-?\d+(?:\.\d+)?)\s*(?:~|-|—|至)\s*(-?\d+(?:\.\d+)?)/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (Number.isFinite(a) && Number.isFinite(b)) return Number(((a + b) / 2).toFixed(2));
    }
    const single = cleaned.match(/-?\d+(?:\.\d+)?/);
    if (single) {
      const n = Number(single[0]);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

function normalizeRate(val: unknown): number | null {
  const isPercentStr = typeof val === 'string' && val.includes('%');
  const n = finiteNum(val);
  if (n == null) return null;
  if (isPercentStr || (Math.abs(n) > 1.5 && Math.abs(n) <= 100)) {
    return Number((n / 100).toFixed(4));
  }
  return Number(n.toFixed(4));
}

function parseHttpUrl(raw: unknown): { url: string; domain: string } | null {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return null;
  try {
    const u = new URL(raw.trim());
    if (!u.hostname || !u.hostname.includes('.')) return null;
    return { url: u.href, domain: u.hostname.replace(/^www\./i, '') };
  } catch {
    return null;
  }
}

function mapAiProfile(r: Row): ProductAiProfile {
  const sq = r.search_queries ?? {};
  const attr = r.attributes ?? {};
  return {
    productId: Number(r.product_id),
    canonicalName: String(r.canonical_name),
    canonicalNameZh: r.canonical_name_zh ?? null,
    categoryStd: r.category_std ?? null,
    searchQueries: {
      global: Array.isArray(sq.global) ? sq.global.map(String) : [],
      amazon: sq.amazon ? String(sq.amazon) : null,
      social: sq.social ? String(sq.social) : null,
      supply1688: Array.isArray(sq.supply1688) ? sq.supply1688.map(String) : [],
    },
    attributes: {
      material: attr.material ? String(attr.material) : null,
      targetUser: attr.targetUser ? String(attr.targetUser) : null,
      useCase: attr.useCase ? String(attr.useCase) : null,
      sellingPoints: Array.isArray(attr.sellingPoints) ? attr.sellingPoints.map(String) : [],
      weightGramsEst: finiteNum(attr.weightGramsEst),
      shippingTier: attr.shippingTier ? String(attr.shippingTier) : null,
      ipRiskLevel: ['low', 'medium', 'high'].includes(attr.ipRiskLevel) ? attr.ipRiskLevel : 'low',
      complianceNotes: Array.isArray(attr.complianceNotes) ? attr.complianceNotes.map(String) : [],
    },
    hasEmbedding: Array.isArray(r.embedding) && r.embedding.length > 0,
    modelUsed: r.model_used ?? null,
    analyzedAt: new Date(r.analyzed_at).toISOString(),
  };
}

function mapWebIntel(r: Row): WebIntelSnapshot {
  const mp = r.market_price ?? {};
  const sp = r.social_painpoints ?? {};
  const s1688 = r.supply_1688 ?? {};
  return {
    id: Number(r.id),
    productId: r.product_id != null ? Number(r.product_id) : null,
    clusterId: r.cluster_id != null ? Number(r.cluster_id) : null,
    searchPlugin: String(r.search_plugin),
    modelUsed: String(r.model_used),
    queriesUsed: Array.isArray(r.queries_used) ? r.queries_used.map(String) : [],
    summaryMd: String(r.summary_md || ''),
    marketPrice: {
      amazonPriceRangeUsd: mp.amazonPriceRangeUsd ?? null,
      independentSiteRangeUsd: mp.independentSiteRangeUsd ?? null,
      pricePositioning: mp.pricePositioning ?? null,
      competitors: Array.isArray(mp.competitors) ? mp.competitors : [],
    },
    socialPainpoints: {
      buzzLevel: ['high', 'medium', 'low'].includes(sp.buzzLevel) ? sp.buzzLevel : null,
      trendSummary: sp.trendSummary ?? null,
      painPoints: Array.isArray(sp.painPoints) ? sp.painPoints.map(String) : [],
      redesignIdeas: Array.isArray(sp.redesignIdeas) ? sp.redesignIdeas.map(String) : [],
    },
    supply1688: {
      keywords1688: Array.isArray(s1688.keywords1688) ? s1688.keywords1688.map(String) : [],
      wholesaleRangeCny: s1688.wholesaleRangeCny ?? null,
      estimatedSupplyCostCny: finiteNum(s1688.estimatedSupplyCostCny),
      estimatedShippingCny: finiteNum(s1688.estimatedShippingCny),
      estimatedMarginRate: normalizeRate(s1688.estimatedMarginRate),
      verdict: ['strong_buy', 'watch', 'pass'].includes(s1688.verdict) ? s1688.verdict : null,
      verdictReason: s1688.verdictReason ?? null,
    },
    citations: Array.isArray(r.citations) ? r.citations : [],
    fetchedAt: new Date(r.fetched_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
  };
}

function mapAiReport(r: Row): AiReport {
  return {
    id: Number(r.id),
    kind: String(r.kind || 'ask'),
    title: String(r.title || 'AI 选品分析'),
    prompt: String(r.prompt || ''),
    agentEngine: String(r.agent_engine || 'builtin_api'),
    sessionId: r.session_id ? String(r.session_id) : null,
    webSearchUsed: Boolean(r.web_search_used),
    searchPlugin: r.search_plugin ?? null,
    modelUsed: String(r.model_used || ''),
    answerMd: String(r.answer_md || ''),
    toolCalls: Array.isArray(r.tool_calls) ? r.tool_calls : [],
    referencedProducts: Array.isArray(r.referenced_products) ? r.referenced_products : [],
    citations: Array.isArray(r.citations) ? r.citations : [],
    createdAt: new Date(r.created_at).toISOString(),
  };
}

// ====================================================================== 1. 状态总览与连通性测试

export async function getAiOverview(db: Queryable, role: 'admin' | 'user' = 'user'): Promise<AiStatusOverview> {
  const [cfg, codex, codexBound, codexModelInfo, dbRes] = await Promise.all([
    loadAiConfig(db),
    detectLocalCodex(),
    isCodexMcpBound(),
    discoverLocalCodexModels(),
    db.query(
      `SELECT
         (SELECT count(*)::int FROM products p WHERE NOT (${excludedShopProductSql('p')})) AS total_products,
         (SELECT count(*)::int FROM product_ai_profiles) AS profiled_products,
         (SELECT count(*)::int FROM product_clusters) AS cluster_count,
         (SELECT count(*)::int FROM product_clusters WHERE array_length(platforms, 1) >= 2 OR price_spread_ratio >= 1.25) AS arb_count,
         (SELECT count(*)::int FROM web_intel_snapshots) AS intel_count,
         (SELECT count(*)::int FROM ai_reports) AS report_count`,
    ),
  ]);
  const s = dbRes.rows[0]!;
  return {
    configured: (cfg.enabled && Boolean(cfg.apiKey)) || codex.available,
    codexAvailable: codex.available,
    codexVersion: codex.version,
    codexRegisteredMcp: codexBound,
    codexModels: codexModelInfo.models,
    defaultCodexModel: codexModelInfo.recommendedModel,
    mcpToolCount: getToolsForRole(role).length,
    model: cfg.enabled && cfg.apiKey ? cfg.model : codexModelInfo.recommendedModel || codex.version || cfg.model,
    searchPlugin: cfg.searchPlugin,
    totalProducts: s.total_products,
    profiledProducts: s.profiled_products,
    clusterCount: s.cluster_count,
    arbitrageClusterCount: s.arb_count,
    intelSnapshotCount: s.intel_count,
    reportCount: s.report_count,
  };
}

export async function testAiConnection(db: Queryable, req: AiTestRequest): Promise<AiTestResponse> {
  const cfg = await resolveRuntimeAiConfig(db, req);
  const t0 = Date.now();
  const useWeb = Boolean(req.testWebSearch && cfg.searchPlugin !== 'none');
  const prompt = useWeb
    ? '请联网检索并用一句话简述今天北美跨境电商（Amazon / Walmart / Temu）的一个热销家居或电子趋势品类，并在句中附带 1 个真实参考链接。'
    : '请回复「Selection Radar AI 模型连接正常」并简述你的模型名称。';
  const res = await callChatWithWebSearch(cfg, {
    messages: [{ role: 'user', content: prompt }],
    enableWebSearch: useWeb,
    searchQueries: ['Amazon Walmart bestseller kitchen home gadget trend'],
    timeoutMs: 45_000,
  });
  return {
    ok: true,
    latencyMs: Date.now() - t0,
    model: res.model,
    resolvedPlugin: res.resolvedPlugin,
    replyPreview: res.content.slice(0, 400),
    citations: res.citations,
  };
}

// ====================================================================== 2. 数据结构化清洗与跨平台同款聚类

export async function organizeProducts(
  db: Db,
  opts: Partial<AiOrganizeRequest> & { productIds?: number[] } = {},
): Promise<{ profiled: number; clusters: number }> {
  const cfg = await resolveRuntimeAiConfig(db);
  const limit = Math.min(100, Math.max(1, opts.limit ?? 24));

  const targetRows = opts.productIds?.length
    ? await db.query<Row>(
        `SELECT p.id, p.platform, p.site, p.title, p.title_zh, p.category_path, p.price_usd
         FROM products p WHERE p.id = ANY($1::bigint[])`,
        [opts.productIds],
      )
    : await db.query<Row>(
        `SELECT p.id, p.platform, p.site, p.title, p.title_zh, p.category_path, p.price_usd
         FROM products p
         LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
         WHERE ($1::boolean OR ap.product_id IS NULL)
         ORDER BY p.score DESC, p.sales_7d DESC NULLS LAST, p.id DESC
         LIMIT $2`,
        [Boolean(opts.forceReanalyze), limit],
      );

  const items = targetRows.rows;
  let profiled = 0;

  for (let i = 0; i < items.length; i += 8) {
    const chunk = items.slice(i, i + 8);
    const inputList = chunk.map((r) => ({
      id: Number(r.id),
      platform: r.platform,
      site: String(r.site).trim(),
      title: r.title,
      titleZh: r.title_zh,
      category: r.category_path,
      priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
    }));

    const sysPrompt = `你是跨境电商商品数据清洗专家。请将输入的电商商品标题（常含营销堆砌词）清洗为标准化结构化特征，只输出严格合法的 JSON 对象，格式如下：
{
  "items": [
    {
      "id": 商品数字ID,
      "canonicalName": "去除促销词/尺码堆砌后的3~7个英文核心品名单词（用于Amazon和Google精准搜同款）",
      "canonicalNameZh": "简洁准确的中文标准品名（4~12字）",
      "categoryStd": "统一标准二级类目，如 家居厨房 > 备餐切配",
      "searchQueries": {
        "global": ["英文核心品名搜价词1", "英文核心品名搜价词2"],
        "amazon": "Amazon精准同款搜索词",
        "social": "TikTok / Reddit 测评与痛点搜索英文词",
        "supply1688": ["1688中文源头工厂找货词1", "1688中文找货词2"]
      },
      "attributes": {
        "material": "核心材质（如不锈钢/ABS/硅胶）",
        "targetUser": "目标人群",
        "useCase": "使用场景",
        "sellingPoints": ["卖点1", "卖点2"],
        "weightGramsEst": 预估含包装克重整数(如 350),
        "shippingTier": "轻小件(<500g) | 标准件(0.5-2kg) | 中大件(>2kg)",
        "ipRiskLevel": "low | medium | high",
        "complianceNotes": ["如带电需UL/FCC、食品接触需FDA、知名品牌词预警等，无则空数组"]
      }
    }
  ]
}`;

    const llm = await callChatWithWebSearch(cfg, {
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: JSON.stringify(inputList) },
      ],
      enableWebSearch: false,
      temperature: 0.1,
    });

    const parsed = extractJsonObject(llm.content);
    const parsedItems = Array.isArray(parsed?.items) ? (parsed!.items as Row[]) : [];
    const byId = new Map<number, Row>();
    for (const pi of parsedItems) {
      if (pi?.id != null) byId.set(Number(pi.id), pi);
    }

    const prepared = chunk.map((raw) => {
      const id = Number(raw.id);
      const ai = byId.get(id);
      const fallbackEn = String(raw.title).replace(/[^\w\s-]/g, ' ').trim().split(/\s+/).slice(0, 6).join(' ') || String(raw.title).slice(0, 60);
      const canonicalName = String(ai?.canonicalName || fallbackEn).trim().slice(0, 160);
      const canonicalNameZh = String(ai?.canonicalNameZh || raw.title_zh || raw.title).trim().slice(0, 120);
      const categoryStd = ai?.categoryStd ? String(ai.categoryStd).trim().slice(0, 100) : (raw.category_path ?? null);
      const searchQueries = ai?.searchQueries ?? {
        global: [canonicalName],
        amazon: canonicalName,
        social: `${canonicalName} review problems`,
        supply1688: [canonicalNameZh],
      };
      const attributes = ai?.attributes ?? {
        sellingPoints: [],
        ipRiskLevel: 'low',
        complianceNotes: [],
      };
      return { id, canonicalName, canonicalNameZh, categoryStd, searchQueries, attributes };
    });

    const embeddings = await callEmbeddings(
      cfg,
      prepared.map((p) => `${p.canonicalName} | ${p.canonicalNameZh} | ${p.categoryStd ?? ''}`),
    );

    for (let idx = 0; idx < prepared.length; idx++) {
      const p = prepared[idx]!;
      const emb = embeddings?.[idx] ?? null;
      await db.query(
        `INSERT INTO product_ai_profiles (
           product_id, canonical_name, canonical_name_zh, category_std, search_queries, attributes, embedding, model_used, analyzed_at
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::real[], $8, now())
         ON CONFLICT (product_id) DO UPDATE SET
           canonical_name = EXCLUDED.canonical_name,
           canonical_name_zh = EXCLUDED.canonical_name_zh,
           category_std = EXCLUDED.category_std,
           search_queries = EXCLUDED.search_queries,
           attributes = EXCLUDED.attributes,
           embedding = COALESCE(EXCLUDED.embedding, product_ai_profiles.embedding),
           model_used = EXCLUDED.model_used,
           analyzed_at = now()`,
        [
          p.id,
          p.canonicalName,
          p.canonicalNameZh,
          p.categoryStd,
          JSON.stringify(p.searchQueries),
          JSON.stringify(p.attributes),
          emb,
          llm.model,
        ],
      );
      profiled++;
    }
    await recomputeProductCategories(
      db,
      prepared.map((p) => p.id),
    );
  }

  const clusters = await rebuildProductClusters(db);
  return { profiled, clusters };
}

/**
 * 基于语义向量余弦相似度 + 标准品名词汇重合度，将多平台同款或高度近似款自动聚合成「同款商品簇」。
 */
export async function rebuildProductClusters(db: Db): Promise<number> {
  const { rows } = await db.query<Row>(
    `SELECT ap.product_id, ap.canonical_name, ap.canonical_name_zh, ap.category_std, ap.embedding,
            p.platform, p.site, p.price_usd, COALESCE(p.sales_7d, 0) AS sales_7d
     FROM product_ai_profiles ap
     JOIN products p ON p.id = ap.product_id
     ORDER BY COALESCE(p.sales_7d, 0) DESC, p.score DESC, ap.product_id`,
  );

  interface ClusterSeed {
    rep: Row;
    members: Array<{ row: Row; sim: number }>;
  }
  const seeds: ClusterSeed[] = [];

  for (const r of rows) {
    let bestIdx = -1;
    let bestSim = 0;

    for (let i = 0; i < seeds.length; i++) {
      const rep = seeds[i]!.rep;
      const embSim = cosineSim(r.embedding, rep.embedding);
      const lexSim = textSimilarity(String(r.canonical_name), String(rep.canonical_name));
      const sameCat = r.category_std && rep.category_std && r.category_std === rep.category_std ? 0.08 : 0;
      const score = embSim > 0 ? Math.max(embSim, lexSim + sameCat) : lexSim + sameCat;
      const threshold = embSim > 0 ? 0.84 : 0.56;
      if (score >= threshold && score > bestSim) {
        bestSim = score;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      seeds[bestIdx]!.members.push({ row: r, sim: Math.min(1, Number(bestSim.toFixed(4))) });
    } else {
      seeds.push({ rep: r, members: [{ row: r, sim: 1 }] });
    }
  }

  // 只持久化 >= 2 个链接（跨店/跨平台同款）的簇，避免单品噪音
  const multiClusters = seeds.filter((s) => s.members.length >= 2);

  await withTx(db, async (tx) => {
    await tx.query('DELETE FROM product_clusters');
    for (const c of multiClusters) {
      const platforms = [...new Set(c.members.map((m) => String(m.row.platform)))];
      const missing = PLATFORMS.filter((pl) => !platforms.includes(pl));
      const prices = c.members
        .map((m) => (m.row.price_usd != null ? Number(m.row.price_usd) : null))
        .filter((v): v is number => v != null && v > 0);
      const minP = prices.length ? Math.min(...prices) : null;
      const maxP = prices.length ? Math.max(...prices) : null;
      const spread = minP && maxP && minP > 0 ? Number((maxP / minP).toFixed(2)) : null;
      const totalSales7d = c.members.reduce((acc, m) => acc + Number(m.row.sales_7d || 0), 0);
      const titleZh = String(c.rep.canonical_name_zh || c.rep.canonical_name);
      const summary =
        platforms.length >= 2 && spread && spread >= 1.3
          ? `跨 ${platforms.length} 平台同款，最高/最低价差 ${spread}x；尚未覆盖平台：${missing.length ? missing.join(' / ') : '无'}`
          : `同站多链接同款聚合（共 ${c.members.length} 条），尚未覆盖平台：${missing.join(' / ')}`;

      const ins = await tx.query<{ id: number }>(
        `INSERT INTO product_clusters (
           canonical_name, title_zh, category_std, platforms, missing_platforms,
           product_count, min_price_usd, max_price_usd, price_spread_ratio, total_sales_7d, summary, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
         RETURNING id`,
        [
          String(c.rep.canonical_name),
          titleZh,
          c.rep.category_std ?? null,
          platforms,
          missing,
          c.members.length,
          minP,
          maxP,
          spread,
          totalSales7d,
          summary,
        ],
      );
      const cid = ins.rows[0]!.id;
      for (const m of c.members) {
        await tx.query(
          'INSERT INTO product_cluster_items (cluster_id, product_id, similarity) VALUES ($1, $2, $3)',
          [cid, m.row.product_id, m.sim],
        );
      }
    }
  });

  return multiClusters.length;
}

// ====================================================================== 3. 单品三合一全网搜索深挖

export async function getProductAiBundle(db: Queryable, productId: number): Promise<ProductAiBundle> {
  const [profRes, intelRes] = await Promise.all([
    db.query('SELECT * FROM product_ai_profiles WHERE product_id = $1', [productId]),
    db.query('SELECT * FROM web_intel_snapshots WHERE product_id = $1 ORDER BY fetched_at DESC LIMIT 1', [productId]),
  ]);

  const profile = profRes.rows[0] ? mapAiProfile(profRes.rows[0]) : null;
  const latestIntel = intelRes.rows[0] ? mapWebIntel(intelRes.rows[0]) : null;

  let similarProducts: ProductAiBundle['similarProducts'] = [];
  if (profile) {
    const simRows = await db.query<Row>(
      `SELECT p.id, p.platform, p.site, COALESCE(p.title_zh, p.title) AS title, p.image, p.price_usd, p.sales_7d,
              similarity(ap.canonical_name, $2) AS sim
       FROM product_ai_profiles ap
       JOIN products p ON p.id = ap.product_id
       WHERE ap.product_id <> $1 AND similarity(ap.canonical_name, $2) >= 0.25
       ORDER BY sim DESC, p.sales_7d DESC NULLS LAST
       LIMIT 6`,
      [productId, profile.canonicalName],
    );
    similarProducts = simRows.rows.map((r) => ({
      id: Number(r.id),
      platform: r.platform as Platform,
      site: String(r.site).trim(),
      title: String(r.title),
      image: r.image ?? null,
      priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
      sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
      similarity: Number(Number(r.sim || 0).toFixed(2)),
    }));
  }

  return { profile, latestIntel, similarProducts };
}

export async function researchProductWebIntel(
  db: Db,
  productId: number,
  opts: { forceRefresh?: boolean } = {},
): Promise<ProductAiBundle> {
  const prodRes = await db.query<Row>('SELECT * FROM products WHERE id = $1', [productId]);
  const prod = prodRes.rows[0];
  if (!prod) throw notFound('商品不存在');

  if (!opts.forceRefresh) {
    const cached = await db.query('SELECT * FROM web_intel_snapshots WHERE product_id = $1 AND expires_at > now() ORDER BY fetched_at DESC LIMIT 1', [
      productId,
    ]);
    if (cached.rows[0]) {
      return getProductAiBundle(db, productId);
    }
  }

  const cfg = await resolveRuntimeAiConfig(db);

  // 确保该单品先完成标准化特征提取，获得干净的英文/1688 搜索词
  const existingProf = await db.query('SELECT * FROM product_ai_profiles WHERE product_id = $1', [productId]);
  if (!existingProf.rows[0]) {
    await organizeProducts(db, { productIds: [productId] });
  }
  const profRow = (await db.query('SELECT * FROM product_ai_profiles WHERE product_id = $1', [productId])).rows[0];
  const prof = profRow ? mapAiProfile(profRow) : null;

  const rates = await loadRates(db);
  const cnyPerUsd = rates.get('CNY') ? 1 / rates.get('CNY')! : 7.2;
  const priceUsd = prod.price_usd != null ? Number(prod.price_usd) : null;
  const priceCnyEst = priceUsd != null ? Number((priceUsd * cnyPerUsd).toFixed(2)) : null;

  const queries = [
    prof?.searchQueries.amazon ? `${prof.searchQueries.amazon} Amazon Walmart price` : `${prod.title.slice(0, 60)} Amazon price`,
    prof?.searchQueries.social ? `${prof.searchQueries.social} TikTok Reddit review complaints` : `${prof?.canonicalName ?? prod.title.slice(0, 50)} review complaints`,
    ...(prof?.searchQueries.supply1688?.slice(0, 1).map((q) => `${q} 1688 批发 厂家价格`) ?? []),
  ];

  const clusterRow = await db.query<{ cluster_id: number }>('SELECT cluster_id FROM product_cluster_items WHERE product_id = $1', [productId]);
  const clusterId = clusterRow.rows[0]?.cluster_id ?? null;

  const sysPrompt = `你是资深跨境电商选品与供应链财务总监。请启用联网搜索，针对给定商品一次性完成以下三大维度的真实全网调研与算账，并只输出严格合法的 JSON 对象（不要输出多余前后缀）：

{
  "summaryMd": "200~350字精炼中文选品研判结论（使用 Markdown 要点，含跨平台溢价空间、核心改款建议、毛利安全边际）",
  "marketPrice": {
    "amazonPriceRangeUsd": "Amazon 同款主流零售价区间，如 $18.99 - $26.99",
    "independentSiteRangeUsd": "独立站/Walmart/eBay 同款价格带，如 $22.00 - $34.00",
    "pricePositioning": "对比当前商品售价的竞争力结论（如：当前 Temu 售价仅为 Amazon 均价的 35%，具备极强跨平台溢价空间）",
    "competitors": [
      { "platform": "Amazon/Walmart/eBay/独立站", "title": "代表竞品简称", "priceText": "$21.99", "url": "真实网页链接或null" }
    ]
  },
  "socialPainpoints": {
    "buzzLevel": "high | medium | low",
    "trendSummary": "TikTok / Reddit / YouTube 近期讨论热度与消费趋势简述",
    "painPoints": [
      "买家真实高频差评痛点1（如：刀片卡扣易断裂）",
      "买家真实高频差评痛点2",
      "买家真实高频差评痛点3"
    ],
    "redesignIdeas": [
      "低成本微创新改款切入点1（如：加配防割护手器与替换硅胶垫）",
      "改款切入点2"
    ]
  },
  "supply1688": {
    "keywords1688": ["1688源头找货精准中文词1", "找货词2"],
    "wholesaleRangeCny": "1688 同款阶梯拿货价区间，如 ¥14.5 - ¥22.0",
    "estimatedSupplyCostCny": 建议核算单件采购价数字(CNY，如 18),
    "estimatedShippingCny": 按预估重量核算跨境头程单件运费数字(CNY，如 26),
    "estimatedMarginRate": 按(折算人民币售价 * 0.85 - 采购价 - 头程运费) / 折算人民币售价 计算出的0~1小数毛利率(如 0.34),
    "verdict": "strong_buy | watch | pass",
    "verdictReason": "一句话立项结论依据"
  }
}`;

  const userContext = {
    platform: prod.platform,
    site: String(prod.site).trim(),
    titleOriginal: prod.title,
    titleZh: prod.title_zh,
    canonicalName: prof?.canonicalName,
    attributes: prof?.attributes,
    currentPriceUsd: priceUsd,
    currentPriceCnyEquivalent: priceCnyEst,
    exchangeRateUsdToCny: Number(cnyPerUsd.toFixed(2)),
    sales7d: prod.sales_7d,
    reviews: prod.reviews,
    rating: prod.rating != null ? Number(prod.rating) : null,
    recommendedSearchQueries: queries,
  };

  const llm = await callChatWithWebSearch(cfg, {
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: JSON.stringify(userContext) },
    ],
    enableWebSearch: cfg.searchPlugin !== 'none',
    searchQueries: queries,
    temperature: 0.2,
    timeoutMs: 110_000,
  });

  const parsed = extractJsonObject(llm.content) ?? {};
  const summaryMd = typeof parsed.summaryMd === 'string' && parsed.summaryMd.trim() ? parsed.summaryMd.trim() : llm.content.slice(0, 2000);
  const marketPrice = (parsed.marketPrice as Record<string, unknown>) ?? {};
  const socialPainpoints = (parsed.socialPainpoints as Record<string, unknown>) ?? {};
  const rawSupply = (parsed.supply1688 as Record<string, unknown>) ?? {};
  const supply1688 = {
    ...rawSupply,
    estimatedSupplyCostCny: finiteNum(rawSupply.estimatedSupplyCostCny),
    estimatedShippingCny: finiteNum(rawSupply.estimatedShippingCny),
    estimatedMarginRate: normalizeRate(rawSupply.estimatedMarginRate),
  };

  const mergedCitations = [...llm.citations];
  const seenUrls = new Set(mergedCitations.map((c) => c.url));
  if (Array.isArray(marketPrice.competitors)) {
    for (const comp of marketPrice.competitors as Array<{ title?: string; url?: string }>) {
      const parsedUrl = parseHttpUrl(comp?.url);
      if (parsedUrl && !seenUrls.has(parsedUrl.url)) {
        seenUrls.add(parsedUrl.url);
        mergedCitations.push({ title: comp.title || parsedUrl.domain, url: parsedUrl.url, domain: parsedUrl.domain });
      }
    }
  }

  await db.query(
    `INSERT INTO web_intel_snapshots (
       product_id, cluster_id, search_plugin, model_used, queries_used,
       summary_md, market_price, social_painpoints, supply_1688, citations,
       fetched_at, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, now(), now() + $11 * interval '1 day')`,
    [
      productId,
      clusterId,
      llm.resolvedPlugin,
      llm.model,
      queries,
      summaryMd,
      JSON.stringify(marketPrice),
      JSON.stringify(socialPainpoints),
      JSON.stringify(supply1688),
      JSON.stringify(mergedCitations),
      cfg.cacheDays,
    ],
  );

  return getProductAiBundle(db, productId);
}

/** 将 AI 测算的 1688 采购价与头程运费一键写入当前用户的商品备注试算表（product_notes）。 */
export async function applyIntelCostToNote(
  db: Queryable,
  userId: number,
  productId: number,
): Promise<{ supplyCostCny: number | null; shippingCostCny: number | null; feeRate: number }> {
  const { rows } = await db.query('SELECT supply_1688 FROM web_intel_snapshots WHERE product_id = $1 ORDER BY fetched_at DESC LIMIT 1', [productId]);
  if (!rows[0]) throw badRequest('该商品尚未生成 AI 全网情报，请先点击「AI 联网深挖」');
  const s = rows[0].supply_1688 ?? {};
  const supplyCost = finiteNum(s.estimatedSupplyCostCny);
  const shippingCost = finiteNum(s.estimatedShippingCny);

  const up = await db.query<{ supply_cost_cny: number | null; shipping_cost_cny: number | null; feeRate?: number; fee_rate: number }>(
    `INSERT INTO product_notes (user_id, product_id, supply_cost_cny, shipping_cost_cny, fee_rate, updated_at)
     VALUES ($1, $2, $3, $4, 0.15, now())
     ON CONFLICT (user_id, product_id) DO UPDATE SET
       supply_cost_cny = COALESCE($3, product_notes.supply_cost_cny),
       shipping_cost_cny = COALESCE($4, product_notes.shipping_cost_cny),
       fee_rate = COALESCE(product_notes.fee_rate, 0.15),
       updated_at = now()
     RETURNING supply_cost_cny, shipping_cost_cny, fee_rate`,
    [userId, productId, supplyCost, shippingCost],
  );
  const r = up.rows[0]!;
  return {
    supplyCostCny: r.supply_cost_cny != null ? Number(r.supply_cost_cny) : null,
    shippingCostCny: r.shipping_cost_cny != null ? Number(r.shipping_cost_cny) : null,
    feeRate: Number(r.fee_rate ?? 0.15),
  };
}

// ====================================================================== 4. 列表查询与自然语言库内外融合选品问答

export async function listProductClusters(db: Queryable, limit = 30): Promise<ProductCluster[]> {
  const { rows } = await db.query<Row>(
    `SELECT * FROM product_clusters
     ORDER BY array_length(platforms, 1) DESC, price_spread_ratio DESC NULLS LAST, total_sales_7d DESC
     LIMIT $1`,
    [Math.min(100, Math.max(1, limit))],
  );
  if (rows.length === 0) return [];
  const cids = rows.map((r) => Number(r.id));
  const itemRows = await db.query<Row>(
    `SELECT pci.cluster_id, pci.similarity, p.id, p.platform, p.site,
            COALESCE(p.title_zh, p.title) AS title, p.image, p.url, p.price_usd, p.sales_7d, p.rating
     FROM product_cluster_items pci
     JOIN products p ON p.id = pci.product_id
     WHERE pci.cluster_id = ANY($1::bigint[])
     ORDER BY p.price_usd ASC NULLS LAST`,
    [cids],
  );
  const itemsByCluster = new Map<number, ProductCluster['items']>();
  for (const ir of itemRows.rows) {
    const cid = Number(ir.cluster_id);
    const arr = itemsByCluster.get(cid) ?? [];
    arr.push({
      id: Number(ir.id),
      platform: ir.platform as Platform,
      site: String(ir.site).trim(),
      title: String(ir.title),
      image: ir.image ?? null,
      url: ir.url ?? null,
      priceUsd: ir.price_usd != null ? Number(ir.price_usd) : null,
      sales7d: ir.sales_7d != null ? Number(ir.sales_7d) : null,
      rating: ir.rating != null ? Number(ir.rating) : null,
      similarity: Number(ir.similarity ?? 1),
    });
    itemsByCluster.set(cid, arr);
  }

  return rows.map((r) => ({
    id: Number(r.id),
    canonicalName: String(r.canonical_name),
    titleZh: String(r.title_zh),
    categoryStd: r.category_std ?? null,
    platforms: (r.platforms ?? []) as Platform[],
    missingPlatforms: (r.missing_platforms ?? []) as Platform[],
    productCount: Number(r.product_count),
    minPriceUsd: r.min_price_usd != null ? Number(r.min_price_usd) : null,
    maxPriceUsd: r.max_price_usd != null ? Number(r.max_price_usd) : null,
    priceSpreadRatio: r.price_spread_ratio != null ? Number(r.price_spread_ratio) : null,
    totalSales7d: Number(r.total_sales_7d || 0),
    summary: r.summary ?? null,
    updatedAt: new Date(r.updated_at).toISOString(),
    items: itemsByCluster.get(Number(r.id)) ?? [],
  }));
}

export async function listWebIntelSnapshots(
  db: Queryable,
  limit = 30,
): Promise<Array<WebIntelSnapshot & { productTitle: string | null; platform: Platform | null; site: string | null; priceUsd: number | null; image: string | null }>> {
  const { rows } = await db.query<Row>(
    `SELECT wi.*, COALESCE(p.title_zh, p.title) AS product_title, p.platform, p.site, p.price_usd, p.image
     FROM web_intel_snapshots wi
     LEFT JOIN products p ON p.id = wi.product_id
     ORDER BY wi.fetched_at DESC
     LIMIT $1`,
    [Math.min(100, Math.max(1, limit))],
  );
  return rows.map((r) => ({
    ...mapWebIntel(r),
    productTitle: r.product_title ?? null,
    platform: (r.platform as Platform | null) ?? null,
    site: r.site ? String(r.site).trim() : null,
    priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
    image: r.image ?? null,
  }));
}

export async function listAiReports(db: Queryable, userId: number, isAdmin: boolean, limit = 20): Promise<AiReport[]> {
  const lim = Math.min(50, Math.max(1, limit));
  const { rows } = isAdmin
    ? await db.query('SELECT * FROM ai_reports WHERE user_id = $1 OR user_id IS NULL ORDER BY created_at DESC LIMIT $2', [userId, lim])
    : await db.query('SELECT * FROM ai_reports WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2', [userId, lim]);
  return rows.map(mapAiReport);
}

async function resolveReferencedProductsFromText(db: Queryable, markdown: string): Promise<AiReport['referencedProducts']> {
  const ids = new Set<number>();
  const idRe = /#(\d{1,9})\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(markdown)) !== null) {
    const id = Number(m[1]);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  if (ids.size === 0) return [];
  const { rows } = await db.query<Row>(
    `SELECT id, platform, trim(site) AS site, COALESCE(title_zh, title) AS title, price_usd, sales_7d
     FROM products WHERE id = ANY($1::bigint[]) LIMIT 12`,
    [[...ids].slice(0, 20)],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    platform: r.platform as Platform,
    site: String(r.site).trim(),
    title: String(r.title),
    priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
    sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
  }));
}

export async function askAiAnalyst(
  db: Db,
  actor: McpActor,
  input: AiAskRequest,
  opts?: { serverPort?: number },
): Promise<AiReport> {
  const prompt = input.prompt.trim();
  const title = prompt.length > 36 ? `${prompt.slice(0, 36)}…` : prompt;
  const requestedEngine = input.engine ?? 'auto';
  const codex = await detectLocalCodex();
  const savedCfg = await loadAiConfig(db);
  const apiReady = Boolean(savedCfg.enabled && savedCfg.apiKey);

  const preferCodex =
    requestedEngine === 'codex_mcp' ||
    (requestedEngine === 'auto' && Boolean(opts?.serverPort) && codex.available);

  if (preferCodex) {
    if (!opts?.serverPort) {
      throw badRequest('当前服务未绑定本地 TCP 端口，无法供外部 Codex 进程回调 MCP 总线');
    }
    try {
      const codexRes = await runCodexMcpAgent({
        db,
        actor,
        serverPort: opts.serverPort,
        prompt,
        enableWebSearch: Boolean(input.enableWebSearch),
        codexModel: input.codexModel,
        resumeSessionId: input.sessionId ?? null,
      });

      const refList = await resolveReferencedProductsFromText(db, codexRes.answerMd);
      const ins = await db.query(
        `INSERT INTO ai_reports (
           user_id, kind, title, prompt, agent_engine, session_id,
           web_search_used, search_plugin, model_used, answer_md,
           tool_calls, referenced_products, citations
         )
         VALUES ($1, $2, $3, $4, 'codex_mcp', $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)
         RETURNING *`,
        [
          actor.id,
          input.kind ?? 'ask',
          title,
          prompt,
          codexRes.sessionId,
          codexRes.webSearchUsed,
          codexRes.webSearchUsed ? 'codex_native_search' : 'mcp_only',
          codexRes.modelUsed,
          codexRes.answerMd,
          JSON.stringify(codexRes.toolCalls),
          JSON.stringify(refList),
          JSON.stringify(codexRes.citations),
        ],
      );
      return mapAiReport(ins.rows[0]!);
    } catch (err) {
      // 若用户明确选了 codex_mcp 或未配置备用 API Key，则直接抛出清晰错误；auto 模式下有备用 API Key 则自动平滑降级
      if (requestedEngine === 'codex_mcp' || !apiReady) {
        throw badRequest((err as Error).message);
      }
    }
  }

  const cfg = await resolveRuntimeAiConfig(db);
  if (!cfg.apiKey) {
    throw badRequest('尚未配置 OpenAI 兼容模型密钥，且未启用本地 Codex Agent');
  }
  const userId = actor.id;

  // 1) 从库内精准查询四大核心选品数据切片，避免大模型瞎编数字
  const [platDist, topRising, painCandidates, clusters] = await Promise.all([
    db.query(
      `SELECT p.platform, trim(p.site) AS site, count(*)::int AS sku_count,
              round(avg(p.price_usd), 2) AS avg_price_usd,
              sum(COALESCE(p.sales_7d, 0))::int AS sum_sales_7d
       FROM products p
       WHERE NOT (${excludedShopProductSql('p')})
       GROUP BY p.platform, p.site ORDER BY sku_count DESC`,
    ),
    db.query<Row>(
      `SELECT p.id, p.platform, trim(p.site) AS site, COALESCE(p.title_zh, p.title) AS title, p.title AS title_en,
              p.price_usd, p.sales_7d, p.sold_total, p.reviews, p.rating, p.best_rank, p.rank_delta_7d, p.score,
              ap.canonical_name, ap.category_std
       FROM products p
       LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
       WHERE NOT (${excludedShopProductSql('p')})
       ORDER BY p.score DESC, COALESCE(p.rank_delta_7d, 0) DESC, COALESCE(p.sales_7d, 0) DESC
       LIMIT 15`,
    ),
    db.query<Row>(
      `SELECT p.id, p.platform, trim(p.site) AS site, COALESCE(p.title_zh, p.title) AS title,
              p.price_usd, p.sales_7d, p.reviews, p.rating
       FROM products p
       WHERE NOT (${excludedShopProductSql('p')})
         AND p.rating IS NOT NULL AND p.rating <= 4.3 AND COALESCE(p.reviews, 0) >= 20
       ORDER BY COALESCE(p.sales_7d, 0) DESC, p.reviews DESC
       LIMIT 8`,
    ),
    listProductClusters(db, 8),
  ]);

  // 提取用户问题里的关键词再做一次定向检索
  const kwTokens = prompt
    .replace(/[，。？！、,.?!()（）]/g, ' ')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 4);

  let matchedRows: Row[] = [];
  if (kwTokens.length > 0) {
    const patterns = kwTokens.map((k) => `%${k}%`);
    const mRes = await db.query<Row>(
      `SELECT p.id, p.platform, trim(p.site) AS site, COALESCE(p.title_zh, p.title) AS title, p.title AS title_en,
              p.price_usd, p.sales_7d, p.reviews, p.rating, p.score, ap.canonical_name
       FROM products p
       LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
       WHERE NOT (${excludedShopProductSql('p')})
         AND (p.title ILIKE ANY($1::text[])
          OR COALESCE(p.title_zh, '') ILIKE ANY($1::text[])
          OR COALESCE(ap.canonical_name, '') ILIKE ANY($1::text[])
          OR COALESCE(ap.category_std, '') ILIKE ANY($1::text[]))
       ORDER BY p.score DESC
       LIMIT 12`,
      [patterns],
    );
    matchedRows = mRes.rows;
  }

  const candidateMap = new Map<number, Row>();
  for (const r of [...matchedRows, ...topRising.rows, ...painCandidates.rows]) {
    candidateMap.set(Number(r.id), r);
  }

  const dbSnapshot = {
    platformSummary: platDist.rows,
    keywordMatchedProducts: matchedRows,
    topPotentialProducts: topRising.rows,
    lowRatingHighDemandReformCandidates: painCandidates.rows,
    crossPlatformClusters: clusters.map((c) => ({
      titleZh: c.titleZh,
      canonicalName: c.canonicalName,
      platforms: c.platforms,
      missingPlatforms: c.missingPlatforms,
      minPriceUsd: c.minPriceUsd,
      maxPriceUsd: c.maxPriceUsd,
      priceSpreadRatio: c.priceSpreadRatio,
      totalSales7d: c.totalSales7d,
    })),
  };

  const useWeb = Boolean(input.enableWebSearch && cfg.searchPlugin !== 'none');
  const searchQueries = [
    ...topRising.rows.slice(0, 2).map((r) => `${r.canonical_name || String(r.title_en || r.title).slice(0, 45)} Amazon price 1688`),
    prompt.slice(0, 80),
  ];

  const sysPrompt = `你是「Selection Radar v2」的首席 AI 跨境选品分析师。
你拥有两部分数据来源：
1) 【库内真实采集数据】：包含本系统从 Temu / Walmart / eBay / 美客多 / 亚马逊 实时抓取的精准售价(USD)、7天销量、排名变化、评分评论及同款聚合簇。引用库内商品时请标注 [商品 #ID] 以便用户核对，严禁篡改库内数字。
2) ${useWeb ? '【全网实时联网搜索】：请主动利用联网能力核查重点候选品在 Amazon/独立站 的零售行情、TikTok/Reddit 买家差评痛点、以及 1688 源头拿货价区间与毛利空间，并在文末或行内保留真实参考链接。' : '当前仅使用库内数据模式，请基于库内指标与跨境经验给出量化测算。'}

请输出结构清晰、结论先行、可直接指导选品立项的中文 Markdown 报告。`;

  const llm = await callChatWithWebSearch(cfg, {
    messages: [
      { role: 'system', content: sysPrompt },
      {
        role: 'user',
        content: `【库内最新数据摘要 JSON】\n${JSON.stringify(dbSnapshot)}\n\n【用户分析指令】\n${prompt}`,
      },
    ],
    enableWebSearch: useWeb,
    searchQueries,
    temperature: 0.25,
    timeoutMs: 120_000,
  });

  // 提取回答中提到的商品 #ID（若未显式标注则取 Top 5 关联商品）
  const mentionedIds = new Set<number>();
  const idRe = /#(\d{1,9})\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(llm.content)) !== null) {
    const id = Number(m[1]);
    if (candidateMap.has(id)) mentionedIds.add(id);
  }
  const refList = (mentionedIds.size > 0 ? [...mentionedIds].map((id) => candidateMap.get(id)!) : topRising.rows.slice(0, 5)).map((r) => ({
    id: Number(r.id),
    platform: r.platform as Platform,
    site: String(r.site).trim(),
    title: String(r.title),
    priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
    sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
  }));

  const fallbackTitle = prompt.length > 36 ? `${prompt.slice(0, 36)}…` : prompt;
  const ins = await db.query(
    `INSERT INTO ai_reports (
       user_id, kind, title, prompt, agent_engine,
       web_search_used, search_plugin, model_used, answer_md,
       tool_calls, referenced_products, citations
     )
     VALUES ($1, $2, $3, $4, 'builtin_api', $5, $6, $7, $8, '[]'::jsonb, $9::jsonb, $10::jsonb)
     RETURNING *`,
    [
      userId,
      input.kind ?? 'ask',
      fallbackTitle,
      prompt,
      useWeb,
      useWeb ? llm.resolvedPlugin : null,
      llm.model,
      llm.content,
      JSON.stringify(refList),
      JSON.stringify(llm.citations),
    ],
  );
  return mapAiReport(ins.rows[0]!);
}
