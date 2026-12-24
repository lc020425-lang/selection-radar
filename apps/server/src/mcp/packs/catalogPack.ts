import { z } from 'zod';
import { PLATFORMS, platformSchema } from '@radar/contracts';
import { parseCategoryFilter } from '@radar/domain';
import { getProductAiBundle, listProductClusters } from '../../ai/service';
import { getProductDetail } from '../../services/products';
import { loadRates } from '../../services/settings';
import { excludedShopProductSql } from '../../services/shopIsolation';
import { defineRadarTool, type RadarMcpTool } from '../types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export const catalogPackTools: RadarMcpTool<any>[] = [
  defineRadarTool({
    name: 'radar_overview_stats',
    title: '全库选品数据大盘',
    pack: 'catalog',
    access: 'user',
    description:
      '获取选品雷达全库五大平台（Temu / Walmart / eBay / 美客多 / 亚马逊）的商品总量、各站点均价、近7天总销量、新品数量及监控榜单概况。分析前可先调此工具掌握全局数据分布。',
    inputSchema: z.object({}),
    jsonSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    execute: async (_input, ctx) => {
      const [byPlat, byCat, tracksSummary, recentRuns] = await Promise.all([
        ctx.db.query<Row>(
          `SELECT platform,
                  trim(site) AS site,
                  count(*)::int AS product_count,
                  count(*) FILTER (WHERE listed_at >= now() - interval '30 days' OR first_seen_at >= now() - interval '7 days')::int AS recent_new_count,
                  round(avg(price_usd), 2) AS avg_price_usd,
                  round(min(price_usd), 2) AS min_price_usd,
                  round(max(p.price_usd), 2) AS max_price_usd,
                  sum(COALESCE(p.sales_7d, 0))::int AS total_sales_7d,
                  round(avg(p.rating), 2) AS avg_rating
           FROM products p
           WHERE NOT (${excludedShopProductSql('p')})
           GROUP BY p.platform, p.site
           ORDER BY product_count DESC`,
        ),
        ctx.db.query<Row>(
          `SELECT p.category,
                  count(*)::int AS product_count,
                  round(avg(p.price_usd), 2) AS avg_price_usd,
                  round(avg(p.score)::numeric, 1) AS avg_score,
                  sum(COALESCE(p.sales_7d, 0))::int AS total_sales_7d
           FROM products p
           WHERE NOT (${excludedShopProductSql('p')})
           GROUP BY p.category
           ORDER BY (p.category = '未分类') ASC, product_count DESC
           LIMIT 25`,
        ),
        ctx.db.query<Row>(
          `SELECT kind, platform, count(*)::int AS total, count(*) FILTER (WHERE enabled)::int AS enabled
           FROM tracks WHERE archived_at IS NULL GROUP BY kind, platform ORDER BY platform, kind`,
        ),
        ctx.db.query<Row>(
          `SELECT count(*)::int AS runs_24h,
                  count(*) FILTER (WHERE status IN ('succeeded', 'partial'))::int AS ok_24h,
                  sum(accepted_count)::int AS accepted_24h
           FROM runs WHERE leased_at >= now() - interval '24 hours'`,
        ),
      ]);

      return {
        platformsSupported: PLATFORMS,
        catalogByPlatformSite: byPlat.rows.map((r) => ({
          platform: r.platform,
          site: r.site,
          productCount: r.product_count,
          recentNewCount: r.recent_new_count,
          avgPriceUsd: r.avg_price_usd != null ? Number(r.avg_price_usd) : null,
          priceBandUsd:
            r.min_price_usd != null && r.max_price_usd != null ? `$${r.min_price_usd} ~ $${r.max_price_usd}` : null,
          totalSales7d: r.total_sales_7d,
          avgRating: r.avg_rating != null ? Number(r.avg_rating) : null,
        })),
        byCategory: byCat.rows.map((r) => ({
          category: r.category,
          productCount: Number(r.product_count),
          avgPriceUsd: r.avg_price_usd != null ? Number(r.avg_price_usd) : null,
          avgScore: r.avg_score != null ? Number(r.avg_score) : null,
          totalSales7d: Number(r.total_sales_7d ?? 0),
        })),
        monitoredTracks: tracksSummary.rows,
        last24hScrapeStats: recentRuns.rows[0] ?? { runs_24h: 0, ok_24h: 0, accepted_24h: 0 },
      };
    },
  }),

  defineRadarTool({
    name: 'radar_search_products',
    title: '多维精准筛选商品库',
    pack: 'catalog',
    access: 'user',
    description:
      '按平台、站点、中英关键词、美元价格带、近7天最低销量、评分上下限（如 ≤4.2 挖差评改款）、评论区间（如评论少但销量高挖蓝海）、是否新品、排除自营、指定榜单或店铺等多维度精准检索商品库。返回真实商品 #ID、标题、USD售价、7天销量、评分评论、排名变化与潜力分。',
    inputSchema: z.object({
      platform: platformSchema.optional(),
      site: z.string().trim().max(4).optional(),
      category: z.string().trim().max(240).optional(),
      keyword: z.string().trim().max(120).optional(),
      minPriceUsd: z.number().min(0).optional(),
      maxPriceUsd: z.number().min(0).optional(),
      minSales7d: z.number().min(0).optional(),
      minRating: z.number().min(0).max(5).optional(),
      maxRating: z.number().min(0).max(5).optional(),
      minReviews: z.number().int().min(0).optional(),
      maxReviews: z.number().int().min(0).optional(),
      onlyNew: z.boolean().optional(),
      excludePlatformSeller: z.boolean().optional(),
      includeExcludedShops: z.boolean().optional(),
      trackId: z.number().int().positive().optional(),
      shopName: z.string().trim().max(120).optional(),
      watch: z.enum(['starred', 'candidate', 'ignored']).optional(),
      sortBy: z.enum(['score', 'sales7d', 'rankDelta', 'priceAsc', 'priceDesc', 'reviews', 'lastSeen']).default('score'),
      limit: z.number().int().min(1).max(60).default(20),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '限定平台' },
        site: { type: 'string', description: '两位国家站点码，如 US、MX、BR' },
        category: { type: 'string', description: '按标准/自定义类目过滤（支持逗号分隔多选，如 3C数码,家居厨卫）' },
        keyword: { type: 'string', description: '按商品中/英文标题、类目、店铺名或外部ID模糊匹配（支持空格分词）' },
        minPriceUsd: { type: 'number', description: '最低美元价' },
        maxPriceUsd: { type: 'number', description: '最高美元价' },
        minSales7d: { type: 'number', description: '最低近7天销量' },
        minRating: { type: 'number', description: '最低评分 (0~5)' },
        maxRating: { type: 'number', description: '最高评分 (0~5)，例如传 4.2 寻找差评痛点改款机会' },
        minReviews: { type: 'integer', description: '最少评论数' },
        maxReviews: { type: 'integer', description: '最多评论数，例如传 50 寻找低竞争新品' },
        onlyNew: { type: 'boolean', description: '仅筛选近期新品' },
        excludePlatformSeller: { type: 'boolean', description: '排除平台自营商品' },
        includeExcludedShops: { type: 'boolean', description: '是否包含已与选品库隔离的店铺商品（如自营/福建店，默认 false）' },
        trackId: { type: 'integer', description: '限定某个监控榜单或店铺任务的 trackId' },
        shopName: { type: 'string', description: '按卖家/店铺名称过滤' },
        watch: { type: 'string', enum: ['starred', 'candidate', 'ignored'], description: '筛选当前用户已标记的关注池' },
        sortBy: {
          type: 'string',
          enum: ['score', 'sales7d', 'rankDelta', 'priceAsc', 'priceDesc', 'reviews', 'lastSeen'],
          description: '排序维度：score(潜力分) / sales7d(7天销量) / rankDelta(排名飙升) / priceAsc / priceDesc / reviews / lastSeen',
        },
        limit: { type: 'integer', description: '返回条数上限 (1~60，默认 20)' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const conds: string[] = [];
      const params: unknown[] = [ctx.user.id];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };

      if (!input.watch || input.watch !== 'ignored') {
        conds.push(`COALESCE(n.watch, '') <> 'ignored'`);
      }
      if (!input.includeExcludedShops && input.trackId == null) {
        conds.push(`NOT (${excludedShopProductSql('p')})`);
      }
      if (input.watch) {
        conds.push(`n.watch = ${push(input.watch)}`);
      }
      if (input.platform) {
        conds.push(`p.platform = ${push(input.platform)}`);
      }
      if (input.site) {
        conds.push(`UPPER(TRIM(p.site)) = ${push(input.site.trim().toUpperCase())}`);
      }
      if (input.category) {
        const selectedCats = parseCategoryFilter(input.category);
        if (selectedCats.length > 0) {
          conds.push(`p.category = ANY(${push(selectedCats)}::text[])`);
        }
      }
      if (input.keyword) {
        const tokens = input.keyword
          .split(/\s+/)
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 5);
        for (const tok of tokens) {
          const pIdx = push(`%${tok}%`);
          conds.push(
            `(p.title ILIKE ${pIdx} OR COALESCE(p.title_zh, '') ILIKE ${pIdx} OR COALESCE(p.shop_name, '') ILIKE ${pIdx} OR p.external_id ILIKE ${pIdx} OR COALESCE(ap.canonical_name, '') ILIKE ${pIdx})`,
          );
        }
      }
      if (input.minPriceUsd != null) conds.push(`p.price_usd >= ${push(input.minPriceUsd)}`);
      if (input.maxPriceUsd != null) conds.push(`p.price_usd <= ${push(input.maxPriceUsd)}`);
      if (input.minSales7d != null) conds.push(`COALESCE(p.sales_7d, 0) >= ${push(input.minSales7d)}`);
      if (input.minRating != null) conds.push(`p.rating >= ${push(input.minRating)}`);
      if (input.maxRating != null) conds.push(`p.rating IS NOT NULL AND p.rating <= ${push(input.maxRating)}`);
      if (input.minReviews != null) conds.push(`COALESCE(p.reviews, 0) >= ${push(input.minReviews)}`);
      if (input.maxReviews != null) conds.push(`COALESCE(p.reviews, 0) <= ${push(input.maxReviews)}`);
      if (input.onlyNew) {
        conds.push(`(p.listed_at >= now() - interval '30 days' OR p.first_seen_at >= now() - interval '7 days')`);
      }
      if (input.excludePlatformSeller) {
        conds.push(`COALESCE(p.seller_type, '') <> 'platform'`);
      }
      if (input.trackId != null) {
        conds.push(`EXISTS (SELECT 1 FROM run_ranks rr WHERE rr.product_id = p.id AND rr.track_id = ${push(input.trackId)})`);
      }
      if (input.shopName) {
        conds.push(`COALESCE(p.shop_name, '') ILIKE ${push(`%${input.shopName.trim()}%`)}`);
      }

      const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const orderMap: Record<typeof input.sortBy, string> = {
        score: 'p.score DESC, COALESCE(p.sales_7d, 0) DESC',
        sales7d: 'COALESCE(p.sales_7d, 0) DESC, p.score DESC',
        rankDelta: 'COALESCE(p.rank_delta_7d, -9999) DESC, p.score DESC',
        priceAsc: 'p.price_usd ASC NULLS LAST',
        priceDesc: 'p.price_usd DESC NULLS LAST',
        reviews: 'COALESCE(p.reviews, 0) DESC, p.score DESC',
        lastSeen: 'p.last_seen_at DESC',
      };

      const countRes = await ctx.db.query<{ total: number }>(
        `SELECT count(*)::int AS total
         FROM products p
         LEFT JOIN product_notes n ON n.product_id = p.id AND n.user_id = $1
         LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
         ${whereSql}`,
        params,
      );

      const limParam = push(input.limit);
      const { rows } = await ctx.db.query<Row>(
        `SELECT p.id, p.platform, trim(p.site) AS site, p.external_id, p.category,
                COALESCE(p.title_zh, p.title) AS title_zh, p.title AS title_orig,
                p.price, trim(p.currency) AS currency, p.price_usd,
                p.sales_7d, p.sold_total, p.reviews, p.reviews_7d, p.rating,
                p.best_rank, p.rank_delta_7d, round(p.score::numeric, 1) AS score,
                p.shop_name, p.seller_type, p.url, p.last_seen_at,
                n.watch, n.supply_cost_cny, n.note
         FROM products p
         LEFT JOIN product_notes n ON n.product_id = p.id AND n.user_id = $1
         LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
         ${whereSql}
         ORDER BY ${orderMap[input.sortBy]}
         LIMIT ${limParam}`,
        params,
      );

      return {
        matchedTotal: countRes.rows[0]?.total ?? 0,
        returnedCount: rows.length,
        items: rows.map((r) => ({
          id: Number(r.id),
          refTag: `#${r.id}`,
          platform: r.platform,
          site: r.site,
          category: r.category ?? '未分类',
          externalId: r.external_id,
          titleZh: r.title_zh,
          titleOrig: r.title_orig,
          priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
          localPrice: r.price != null ? `${r.price} ${r.currency || ''}`.trim() : null,
          sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
          soldTotal: r.sold_total != null ? Number(r.sold_total) : null,
          reviews: r.reviews != null ? Number(r.reviews) : null,
          reviews7d: r.reviews_7d != null ? Number(r.reviews_7d) : null,
          rating: r.rating != null ? Number(r.rating) : null,
          bestRank: r.best_rank != null ? Number(r.best_rank) : null,
          rankDelta7d: r.rank_delta_7d != null ? Number(r.rank_delta_7d) : null,
          potentialScore: r.score != null ? Number(r.score) : 0,
          shopName: r.shop_name ?? null,
          sellerType: r.seller_type ?? null,
          userWatch: r.watch ?? null,
          savedSupplyCostCny: r.supply_cost_cny != null ? Number(r.supply_cost_cny) : null,
          userNote: r.note ?? null,
          url: r.url ?? null,
        })),
      };
    },
  }),

  defineRadarTool({
    name: 'radar_get_product_detail',
    title: '单品历史趋势与深度档案',
    pack: 'catalog',
    access: 'user',
    description:
      '根据商品数字 ID（如 125）读取单品完整详情：含原始/中文标题、卖家信息、近30天每日销量与评论趋势序列、在各监控榜单上的历史名次轨迹、用户备注成本及已缓存的 AI 全网情报。',
    inputSchema: z.object({
      productId: z.number().int().positive(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '选品库内的商品数字 ID（不带 # 号）' },
      },
      required: ['productId'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const rates = await loadRates(ctx.db);
      const detail = await getProductDetail(ctx.db, ctx.user.id, input.productId, rates);
      if (!detail) {
        return { error: `商品 #${input.productId} 不存在` };
      }
      const aiBundle = await getProductAiBundle(ctx.db, input.productId).catch(() => null);
      const p = detail.product;
      return {
        product: {
          id: p.id,
          platform: p.platform,
          site: p.site,
          externalId: p.externalId,
          title: p.title,
          titleOrig: p.titleOriginal,
          priceUsd: p.priceUsd,
          localPrice: p.price != null ? `${p.price} ${p.currency ?? ''}`.trim() : null,
          sales7d: p.sales7d?.value ?? null,
          soldTotal: p.sold?.total ?? null,
          reviews: p.reviews,
          rating: p.rating,
          score: p.score,
          shopName: p.shopName,
          sellerType: p.sellerType,
          category: p.category,
          categoryPath: p.categoryPath,
          badges: p.badges,
          listedAt: p.listedAt,
          url: p.url,
          userNote: detail.note,
        },
        dailySeriesLast14d: detail.daily.slice(-14),
        rankHistoryLast14d: detail.ranks.slice(-14),
        aiProfile: aiBundle?.profile ?? null,
        cachedWebIntel: aiBundle?.latestIntel ?? null,
        similarProductsInDb: aiBundle?.similarProducts ?? [],
      };
    },
  }),

  defineRadarTool({
    name: 'radar_find_arbitrage',
    title: '跨平台价差套利与差评改款池',
    pack: 'catalog',
    access: 'user',
    description:
      '一键挖掘两类高确定性选品机会：1) 跨平台同款价差套利簇与蓝海缺口平台；2) 有真实动销和评论基数但评分偏低（差评痛点明显、适合微创新改款）的商品清单。',
    inputSchema: z.object({
      maxRatingForPain: z.number().min(2).max(4.6).default(4.2),
      minReviewsForPain: z.number().int().min(5).default(20),
      limit: z.number().int().min(1).max(30).default(12),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        maxRatingForPain: { type: 'number', description: '差评改款候选的评分上限，默认 4.2' },
        minReviewsForPain: { type: 'integer', description: '差评改款候选的最少评论数，默认 20' },
        limit: { type: 'integer', description: '每类返回条数上限，默认 12' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const [clusters, painRes] = await Promise.all([
        listProductClusters(ctx.db, input.limit),
        ctx.db.query<Row>(
          `SELECT id, platform, trim(site) AS site, COALESCE(title_zh, title) AS title,
                  price_usd, sales_7d, sold_total, reviews, rating, round(score::numeric, 1) AS score, shop_name, url
           FROM products
           WHERE rating IS NOT NULL AND rating <= $1 AND COALESCE(reviews, 0) >= $2
           ORDER BY COALESCE(sales_7d, 0) DESC, reviews DESC, score DESC
           LIMIT $3`,
          [input.maxRatingForPain, input.minReviewsForPain, input.limit],
        ),
      ]);

      return {
        crossPlatformClusters: clusters,
        painPointRedesignCandidates: painRes.rows.map((r) => ({
          id: Number(r.id),
          refTag: `#${r.id}`,
          platform: r.platform,
          site: r.site,
          title: r.title,
          priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
          sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
          soldTotal: r.sold_total != null ? Number(r.sold_total) : null,
          reviews: Number(r.reviews),
          rating: Number(r.rating),
          score: Number(r.score),
          shopName: r.shop_name ?? null,
          url: r.url ?? null,
        })),
      };
    },
  }),
];
