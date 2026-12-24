import { z } from 'zod';
import { platformSchema } from '@radar/contracts';
import { listShops } from '../../services/shops';
import { defineRadarTool, type RadarMcpTool } from '../types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export const shopPackTools: RadarMcpTool<any>[] = [
  defineRadarTool({
    name: 'radar_list_shops',
    title: '竞品店铺与活跃卖家排行',
    pack: 'shops',
    access: 'user',
    description:
      '查询「重点跟踪的竞品店铺」与从各大热销榜单中自动发现的「高动销第三方卖家排行」，包含在售动销款数、近7天上新数、近7天总估销、主力价格带与均分。',
    inputSchema: z.object({
      platform: platformSchema.optional(),
      keyword: z.string().trim().max(100).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '按平台过滤' },
        keyword: { type: 'string', description: '按店铺名或卖家 ID 模糊搜索' },
        limit: { type: 'integer', description: '返回活跃卖家上限 (1~50，默认 20)' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const all = await listShops(ctx.db);
      const kw = input.keyword?.trim().toLowerCase() ?? '';

      const tracked = all.tracked.filter((s) => {
        if (input.platform && s.platform !== input.platform) return false;
        if (kw && !s.name.toLowerCase().includes(kw) && !(s.shopKey ?? '').toLowerCase().includes(kw)) return false;
        return true;
      });

      const discovered = all.discovered
        .filter((d) => {
          if (input.platform && d.platform !== input.platform) return false;
          if (kw && !d.shopName.toLowerCase().includes(kw) && !(d.shopId ?? '').toLowerCase().includes(kw)) return false;
          return true;
        })
        .slice(0, input.limit);

      return {
        trackedShopsCount: tracked.length,
        trackedShops: tracked.map((s) => ({
          trackId: s.trackId,
          platform: s.platform,
          site: s.site,
          name: s.name,
          shopKey: s.shopKey,
          productCount: s.productCount,
          newCount7d: s.newCount7d,
          totalSales7d: s.totalSales7d,
          priceBandUsd:
            s.minPriceUsd != null && s.maxPriceUsd != null ? `$${s.minPriceUsd} ~ $${s.maxPriceUsd}` : null,
          avgRating: s.avgRating,
          lastRunStatus: s.lastRunStatus,
          lastSyncedAt: s.lastSyncedAt,
          url: s.url,
        })),
        discoveredActiveSellersCount: discovered.length,
        discoveredActiveSellers: discovered,
      };
    },
  }),

  defineRadarTool({
    name: 'radar_get_shop_products',
    title: '透视指定店铺全店商品与上新',
    pack: 'shops',
    access: 'user',
    description:
      '传入店铺监控任务的 trackId 或卖家名称 shopName，拉取该店铺在库内的商品清单、近7天新品或爆款排行，用于拆解竞品店铺选品结构与定价策略。',
    inputSchema: z.object({
      trackId: z.number().int().positive().optional(),
      shopName: z.string().trim().max(120).optional(),
      platform: platformSchema.optional(),
      onlyNew7d: z.boolean().default(false),
      limit: z.number().int().min(1).max(60).default(25),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'integer', description: '已跟踪店铺的 trackId' },
        shopName: { type: 'string', description: '卖家名称（未建跟踪任务时可直接按名称查）' },
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '可选限定平台' },
        onlyNew7d: { type: 'boolean', description: '是否仅看近7天新发现/新上架商品' },
        limit: { type: 'integer', description: '返回条数 (1~60，默认 25)' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (!input.trackId && !input.shopName?.trim()) {
        return { error: '请至少提供 trackId 或 shopName 之一' };
      }

      const conds: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };

      if (input.trackId) {
        conds.push(`EXISTS (SELECT 1 FROM run_ranks rr WHERE rr.product_id = p.id AND rr.track_id = ${push(input.trackId)})`);
      }
      if (input.shopName?.trim()) {
        conds.push(`COALESCE(p.shop_name, '') ILIKE ${push(`%${input.shopName.trim()}%`)}`);
      }
      if (input.platform) {
        conds.push(`p.platform = ${push(input.platform)}`);
      }
      if (input.onlyNew7d) {
        conds.push(`p.first_seen_at >= now() - interval '7 days'`);
      }

      const lim = push(input.limit);
      const { rows } = await ctx.db.query<Row>(
        `SELECT p.id, p.platform, trim(p.site) AS site, COALESCE(p.title_zh, p.title) AS title,
                p.price_usd, p.sales_7d, p.sold_total, p.reviews, p.rating, round(p.score::numeric, 1) AS score,
                p.shop_name, p.first_seen_at, p.listed_at, p.url
         FROM products p
         WHERE ${conds.join(' AND ')}
         ORDER BY COALESCE(p.sales_7d, 0) DESC, p.score DESC, p.last_seen_at DESC
         LIMIT ${lim}`,
        params,
      );

      return {
        count: rows.length,
        items: rows.map((r) => ({
          id: Number(r.id),
          refTag: `#${r.id}`,
          platform: r.platform,
          site: r.site,
          title: r.title,
          priceUsd: r.price_usd != null ? Number(r.price_usd) : null,
          sales7d: r.sales_7d != null ? Number(r.sales_7d) : null,
          soldTotal: r.sold_total != null ? Number(r.sold_total) : null,
          reviews: r.reviews != null ? Number(r.reviews) : null,
          rating: r.rating != null ? Number(r.rating) : null,
          score: Number(r.score),
          shopName: r.shop_name ?? null,
          firstSeenAt: new Date(r.first_seen_at).toISOString(),
          listedAt: r.listed_at ? new Date(r.listed_at).toISOString() : null,
          url: r.url ?? null,
        })),
      };
    },
  }),
];
