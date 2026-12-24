import { z } from 'zod';
import { batchWatch, updateProductNote } from '../../services/products';
import { loadRates } from '../../services/settings';
import { defineRadarTool, type RadarMcpTool } from '../types';

export const workspacePackTools: RadarMcpTool<any>[] = [
  defineRadarTool({
    name: 'radar_calc_profit_margin',
    title: '跨境 1688 成本与汇率毛利精算器',
    pack: 'workspace',
    access: 'user',
    description:
      '结合系统实时多币种汇率（CNY / USD / MXN / BRL 等），精确核算某款商品在给定 1688 人民币拿货价、头程运费（人民币）与平台综合费率下的单件美元净利、净利率与保本售价；可选一键写回当前用户的该商品成本笔记。',
    inputSchema: z.object({
      productId: z.number().int().positive().optional(),
      salePriceUsd: z.number().positive().optional(),
      supplyCostCny: z.number().min(0),
      shippingCostCny: z.number().min(0).default(15),
      feeRate: z.number().min(0).max(0.8).default(0.15),
      saveToProductNote: z.boolean().default(false),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '可选：库内商品 ID（传入后若未传 salePriceUsd 会自动读取该商品的美元售价）' },
        salePriceUsd: { type: 'number', description: '可选：目标美元售价（若传了 productId 可省略）' },
        supplyCostCny: { type: 'number', description: '1688 预估采购单价（人民币 ¥）' },
        shippingCostCny: { type: 'number', description: '单件头程+尾程物流成本（人民币 ¥，默认 15）' },
        feeRate: { type: 'number', description: '平台佣金+支付损耗综合比例（0~0.8，默认 0.15 即 15%）' },
        saveToProductNote: { type: 'boolean', description: '是否把该采购成本与运费直接保存到当前用户的单品试算笔记中' },
      },
      required: ['supplyCostCny'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const rates = await loadRates(ctx.db);
      const usdPerCny = rates.get('CNY') ?? 0.1389;
      let priceUsd = input.salePriceUsd ?? null;
      let productTitle: string | null = null;

      if (input.productId) {
        const { rows } = await ctx.db.query<{ price_usd: number | null; title: string }>(
          'SELECT price_usd, COALESCE(title_zh, title) AS title FROM products WHERE id = $1',
          [input.productId],
        );
        if (!rows[0]) return { error: `商品 #${input.productId} 不存在` };
        productTitle = rows[0].title;
        if (priceUsd == null && rows[0].price_usd != null) {
          priceUsd = Number(rows[0].price_usd);
        }
      }

      if (priceUsd == null || priceUsd <= 0) {
        return { error: '请提供有效的 salePriceUsd，或传入带有效价格的 productId' };
      }

      const totalCostUsd = Number(((input.supplyCostCny + input.shippingCostCny) * usdPerCny).toFixed(2));
      const profitUsd = priceUsd * (1 - input.feeRate) - (input.supplyCostCny + input.shippingCostCny) * usdPerCny;
      const margin = profitUsd / priceUsd;
      const breakEvenUsd = Number((totalCostUsd / Math.max(0.05, 1 - input.feeRate)).toFixed(2));

      if (input.saveToProductNote && input.productId) {
        await updateProductNote(ctx.db, ctx.user.id, ctx.user.role === 'admin', input.productId, {
          supplyCostCny: input.supplyCostCny,
          shippingCostCny: input.shippingCostCny,
          feeRate: input.feeRate,
        });
      }

      return {
        productId: input.productId ?? null,
        productTitle,
        salePriceUsd: Number(priceUsd.toFixed(2)),
        cnyToUsdRate: Number(usdPerCny.toFixed(5)),
        approxCnyPerUsd: Number((1 / usdPerCny).toFixed(2)),
        supplyCostCny: input.supplyCostCny,
        shippingCostCny: input.shippingCostCny,
        totalLandedCostUsd: totalCostUsd,
        platformFeeRate: input.feeRate,
        netProfitUsd: Number(profitUsd.toFixed(2)),
        netMarginRate: Number((margin * 100).toFixed(1)) + '%',
        roiPercent: totalCostUsd > 0 ? Number(((profitUsd / totalCostUsd) * 100).toFixed(1)) + '%' : null,
        breakEvenSalePriceUsd: breakEvenUsd,
        savedToUserNote: Boolean(input.saveToProductNote && input.productId),
      };
    },
  }),

  defineRadarTool({
    name: 'radar_mark_products',
    title: '批量标记关注池与选品笔记',
    pack: 'workspace',
    access: 'user',
    description:
      '将筛选出的潜力商品批量加入当前登录用户的私有选品池（starred 重点关注 / candidate 备选立项 / ignored 忽略排除），并可选写入立项备注或自定义标签。按多租户账号严格隔离。',
    inputSchema: z.object({
      productIds: z.array(z.number().int().positive()).min(1).max(50),
      watch: z.enum(['starred', 'candidate', 'ignored']).nullable().optional(),
      note: z.string().trim().max(1000).optional(),
      tags: z.array(z.string().trim().min(1).max(24)).max(10).optional(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        productIds: { type: 'array', items: { type: 'integer' }, description: '要标记的商品 ID 数组' },
        watch: {
          type: ['string', 'null'],
          enum: ['starred', 'candidate', 'ignored', null],
          description: '关注状态：starred(重点关注) / candidate(备选) / ignored(忽略) / null(清除关注)',
        },
        note: { type: 'string', description: '可选：统一写入这些商品的选品分析备注' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：自定义选品标签，如 ["夏季露营", "高毛利"]' },
      },
      required: ['productIds'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      let updatedWatch = 0;
      if (input.watch !== undefined) {
        updatedWatch = await batchWatch(ctx.db, ctx.user.id, input.productIds, input.watch);
      }
      if (input.note !== undefined || input.tags !== undefined) {
        for (const pid of input.productIds) {
          await updateProductNote(ctx.db, ctx.user.id, ctx.user.role === 'admin', pid, {
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
          });
        }
      }
      return {
        ok: true,
        actor: ctx.user.username,
        affectedProductIds: input.productIds,
        updatedWatchCount: updatedWatch,
        appliedWatch: input.watch,
        appliedTags: input.tags ?? null,
      };
    },
  }),
];
