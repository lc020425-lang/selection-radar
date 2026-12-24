import { z } from 'zod';
import {
  HOT_CATEGORY_PRESETS,
  PLATFORM_LABELS,
  type Platform,
  normalizeShopInputUrl,
  platformSchema,
  toggleMercadoLibreInternationalUrl,
} from '@radar/contracts';
import { loadScraperConfig } from '../../scraper/config';
import { enqueueSingleTrackForRemoteWorker } from '../../scraper/remoteWorker';
import { executeTrackRun } from '../../scraper/service';
import { createTrack, importPresetTracks, listTracks, runTrackNow } from '../../services/catalog';
import { logEvent } from '../../services/settings';
import { defineRadarTool, type RadarMcpTool } from '../types';

function buildPlatformSearchUrl(platform: Platform, keyword: string, site: string): string {
  const kw = keyword.trim();
  const s = site.trim().toUpperCase();
  if (platform === 'amazon') {
    const hostMap: Record<string, string> = {
      CA: 'www.amazon.ca',
      MX: 'www.amazon.com.mx',
      GB: 'www.amazon.co.uk',
      UK: 'www.amazon.co.uk',
      DE: 'www.amazon.de',
      FR: 'www.amazon.fr',
      IT: 'www.amazon.it',
      ES: 'www.amazon.es',
      JP: 'www.amazon.co.jp',
      AU: 'www.amazon.com.au',
    };
    return `https://${hostMap[s] ?? 'www.amazon.com'}/s?k=${encodeURIComponent(kw)}`;
  }
  if (platform === 'walmart') {
    const host = s === 'CA' ? 'www.walmart.ca' : 'www.walmart.com';
    return `https://${host}/search?q=${encodeURIComponent(kw)}&sort=best_seller`;
  }
  if (platform === 'ebay') {
    const hostMap: Record<string, string> = {
      GB: 'www.ebay.co.uk',
      UK: 'www.ebay.co.uk',
      DE: 'www.ebay.de',
      AU: 'www.ebay.com.au',
      CA: 'www.ebay.ca',
    };
    const host = hostMap[s] ?? 'www.ebay.com';
    return `https://${host}/sch/i.html?_nkw=${encodeURIComponent(kw)}&LH_BIN=1&_sop=12`;
  }
  if (platform === 'mercadolibre') {
    const slug = kw
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (s === 'BR') return `https://lista.mercadolivre.com.br/${encodeURIComponent(slug || kw)}`;
    const hostMap: Record<string, string> = {
      AR: 'listado.mercadolibre.com.ar',
      CL: 'listado.mercadolibre.cl',
      CO: 'listado.mercadolibre.com.co',
    };
    return `https://${hostMap[s] ?? 'listado.mercadolibre.com.mx'}/${encodeURIComponent(slug || kw)}`;
  }
  const prefix = s && s !== 'US' ? `/${s === 'GB' ? 'uk' : s.toLowerCase()}` : '';
  return `https://www.temu.com${prefix}/search_result.html?search_key=${encodeURIComponent(kw)}`;
}

export const taskOpsPackTools: RadarMcpTool<any>[] = [
  defineRadarTool({
    name: 'radar_list_tracks',
    title: '查看监控榜单与店铺任务列表',
    pack: 'tasks',
    access: 'admin',
    description:
      '查看当前系统中已配置的榜单监控与竞品店铺监控任务列表，支持按平台、类型（list/shop）或关键词过滤，包含任务 ID、下次到期时间、已采商品数及上次运行状态。',
    inputSchema: z.object({
      platform: platformSchema.optional(),
      kind: z.enum(['list', 'shop']).optional(),
      keyword: z.string().trim().max(100).optional(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '按平台过滤' },
        kind: { type: 'string', enum: ['list', 'shop'], description: 'list(类目/搜索榜) 或 shop(竞品店铺)' },
        keyword: { type: 'string', description: '按任务名称或 URL 模糊过滤' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const tracks = await listTracks(ctx.db);
      const kw = input.keyword?.trim().toLowerCase() ?? '';
      const filtered = tracks.filter((t) => {
        if (input.platform && t.platform !== input.platform) return false;
        if (input.kind && t.kind !== input.kind) return false;
        if (kw && !t.name.toLowerCase().includes(kw) && !t.url.toLowerCase().includes(kw)) return false;
        return true;
      });
      return {
        totalCount: filtered.length,
        tracks: filtered.map((t) => ({
          id: t.id,
          kind: t.kind,
          platform: t.platform,
          site: t.site,
          name: t.name,
          url: t.url,
          targetCount: t.targetCount,
          intervalHours: t.intervalHours,
          enabled: t.enabled,
          productCount: t.productCount,
          lastRunStatus: t.lastRun?.status ?? null,
          lastRunAccepted: t.lastRun?.acceptedCount ?? null,
        })),
      };
    },
  }),

  defineRadarTool({
    name: 'radar_create_track',
    title: '快速新建目标榜单或搜索监控任务',
    pack: 'tasks',
    access: 'admin',
    description:
      '快速上目标监控任务：既可直接传入榜单 URL，也可只传 platform + searchKeyword（系统自动生成对应平台的畅销排序搜索 URL，如 Walmart best_seller、eBay 一口价热销榜、美客多类目词、Temu 搜索页），并支持 runImmediately=true 创建后立即异步启动采集！',
    inputSchema: z.object({
      platform: platformSchema,
      site: z.string().trim().max(4).optional(),
      name: z.string().trim().min(1).max(120),
      url: z.string().trim().max(2000).optional(),
      searchKeyword: z.string().trim().max(160).optional(),
      internationalOnly: z.boolean().default(false),
      targetCount: z.number().int().min(10).max(1000).default(60),
      maxPages: z.number().int().min(1).max(20).default(2),
      intervalHours: z.number().int().min(1).max(720).default(24),
      priority: z.number().int().min(1).max(10).default(8),
      runImmediately: z.boolean().default(false),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '目标平台' },
        site: { type: 'string', description: '站点国家码，默认美客多 MX，其余 US' },
        name: { type: 'string', description: '任务显示名称，如「eBay 美国 · 太阳能露营灯热销」' },
        url: { type: 'string', description: '可选：完整的榜单或搜索页 https:// 链接' },
        searchKeyword: {
          type: 'string',
          description: '可选：未提供 url 时直接传品类/产品英文或西语搜索词（如 solar camping lantern），自动生成该平台热销结果页 URL',
        },
        internationalOnly: {
          type: 'boolean',
          description: '美客多专用：设为 true 时自动启用左侧「✈️ Internacional（跨境店 / 中国直发）」筛选',
        },
        targetCount: { type: 'integer', description: '单次抓取目标商品条数 (10~1000，默认 60)' },
        maxPages: { type: 'integer', description: '最多翻页数 (1~20，默认 2)' },
        intervalHours: { type: 'integer', description: '定时巡检间隔小时数 (默认 24)' },
        priority: { type: 'integer', description: '调度优先级 1~10 (默认 8)' },
        runImmediately: { type: 'boolean', description: '创建后是否立即在后台启动首次抓取' },
      },
      required: ['platform', 'name'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const effectiveSite = (input.site?.trim() || (input.platform === 'mercadolibre' ? 'MX' : 'US')).toUpperCase();
      const rawTargetUrl =
        input.url?.trim() || (input.searchKeyword ? buildPlatformSearchUrl(input.platform, input.searchKeyword, effectiveSite) : '');
      const targetUrl =
        rawTargetUrl && input.platform === 'mercadolibre' && input.internationalOnly
          ? toggleMercadoLibreInternationalUrl(rawTargetUrl, true)
          : rawTargetUrl;
      if (!targetUrl) {
        return { error: '请提供完整的 url 或提供 searchKeyword 以自动构建监控地址' };
      }

      // 若已存在相同 (platform, url) 的未归档任务，直接复用避免冲突报错
      const existing = await ctx.db.query<{ id: number; name: string }>(
        'SELECT id, name FROM tracks WHERE platform = $1 AND url = $2 AND archived_at IS NULL LIMIT 1',
        [input.platform, targetUrl],
      );
      if (existing.rows[0]) {
        const trackId = Number(existing.rows[0].id);
        let launched = false;
        if (input.runImmediately) {
          await runTrackNow(ctx.db, trackId);
          const cfg = await loadScraperConfig(ctx.db);
          launched = true;
          if (cfg.engine === 'remote_worker') {
            await enqueueSingleTrackForRemoteWorker(ctx.db, trackId);
          } else {
            void executeTrackRun(ctx.db, { trackId, triggerSource: 'manual', timeZone: ctx.timeZone }).catch(() => undefined);
          }
        }
        return {
          alreadyExisted: true,
          trackId,
          name: existing.rows[0].name,
          url: targetUrl,
          scrapeLaunched: launched,
        };
      }

      const created = await createTrack(ctx.db, {
        kind: 'list',
        platform: input.platform,
        site: effectiveSite,
        name: input.name,
        url: targetUrl,
        targetCount: input.targetCount,
        maxPages: input.maxPages,
        intervalHours: input.intervalHours,
        priority: input.priority,
        enabled: true,
        reviewToSaleRatio: 45,
      });

      await logEvent(ctx.db, {
        kind: 'mcp.track_created',
        actor: ctx.user.username,
        message: `通过 MCP Agent 新建榜单监控：「${created.name}」（${PLATFORM_LABELS[created.platform]} ${created.site}）`,
        detail: { trackId: created.id, url: created.url },
      });

      let launched = false;
      if (input.runImmediately) {
        const cfg = await loadScraperConfig(ctx.db);
        launched = true;
        if (cfg.engine === 'remote_worker') {
          await enqueueSingleTrackForRemoteWorker(ctx.db, created.id);
        } else {
          void executeTrackRun(ctx.db, { trackId: created.id, triggerSource: 'manual', timeZone: ctx.timeZone }).catch(() => undefined);
        }
      }

      return {
        ok: true,
        trackId: created.id,
        platform: created.platform,
        site: created.site,
        name: created.name,
        url: created.url,
        targetCount: created.targetCount,
        scrapeLaunched: launched,
      };
    },
  }),

  defineRadarTool({
    name: 'radar_add_shop_monitor',
    title: '快速添加竞品店铺跟踪任务',
    pack: 'tasks',
    access: 'admin',
    description:
      '快速添加四大平台任意竞争对手店铺的全店商品跟踪监控：支持直接传店铺链接、eBay 卖家名、Walmart 数字 Seller ID、Temu mall_id 或美客多店铺标识，自动标准化为全店商品抓取地址。',
    inputSchema: z.object({
      platform: platformSchema,
      site: z.string().trim().max(4).optional(),
      shopInput: z.string().trim().min(1).max(2000),
      name: z.string().trim().max(120).optional(),
      targetCount: z.number().int().min(20).max(1000).default(200),
      intervalHours: z.number().int().min(1).max(720).default(24),
      runImmediately: z.boolean().default(false),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'], description: '店铺所属平台' },
        site: { type: 'string', description: '站点国家码，如 US / MX' },
        shopInput: { type: 'string', description: '店铺主页链接，或卖家用户名 / Seller ID / mall_id' },
        name: { type: 'string', description: '可选：店铺备注名（不填则从链接或标识自动推断）' },
        targetCount: { type: 'integer', description: '单次抓取上限，默认 200 款' },
        intervalHours: { type: 'integer', description: '自动巡检间隔小时数，默认 24' },
        runImmediately: { type: 'boolean', description: '创建后是否立即在后台启动首次全店抓取' },
      },
      required: ['platform', 'shopInput'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const effectiveSite = (input.site?.trim() || (input.platform === 'mercadolibre' ? 'MX' : 'US')).toUpperCase();
      const norm = normalizeShopInputUrl(input.platform, input.shopInput, effectiveSite);
      const shopName = input.name?.trim() || norm.inferredName || input.shopInput.trim().slice(0, 60);

      const existing = await ctx.db.query<{ id: number; name: string }>(
        'SELECT id, name FROM tracks WHERE platform = $1 AND url = $2 AND archived_at IS NULL LIMIT 1',
        [input.platform, norm.url],
      );
      if (existing.rows[0]) {
        const trackId = Number(existing.rows[0].id);
        let launched = false;
        if (input.runImmediately) {
          await runTrackNow(ctx.db, trackId);
          const cfg = await loadScraperConfig(ctx.db);
          launched = true;
          if (cfg.engine === 'remote_worker') {
            await enqueueSingleTrackForRemoteWorker(ctx.db, trackId);
          } else {
            void executeTrackRun(ctx.db, { trackId, triggerSource: 'manual', timeZone: ctx.timeZone }).catch(() => undefined);
          }
        }
        return {
          alreadyExisted: true,
          trackId,
          name: existing.rows[0].name,
          normalizedUrl: norm.url,
          scrapeLaunched: launched,
        };
      }

      const created = await createTrack(ctx.db, {
        kind: 'shop',
        platform: input.platform,
        site: effectiveSite,
        name: shopName,
        url: norm.url,
        shopKey: norm.shopKey,
        targetCount: input.targetCount,
        maxPages: 10,
        intervalHours: input.intervalHours,
        priority: 7,
        enabled: true,
        reviewToSaleRatio: 45,
      });

      await logEvent(ctx.db, {
        kind: 'mcp.shop_added',
        actor: ctx.user.username,
        message: `通过 MCP Agent 添加竞品店铺跟踪：「${created.name}」`,
        detail: { trackId: created.id, url: created.url },
      });

      let launched = false;
      if (input.runImmediately) {
        const cfg = await loadScraperConfig(ctx.db);
        launched = true;
        if (cfg.engine === 'remote_worker') {
          await enqueueSingleTrackForRemoteWorker(ctx.db, created.id);
        } else {
          void executeTrackRun(ctx.db, { trackId: created.id, triggerSource: 'manual', timeZone: ctx.timeZone }).catch(() => undefined);
        }
      }

      return {
        ok: true,
        trackId: created.id,
        name: created.name,
        platform: created.platform,
        site: created.site,
        normalizedUrl: created.url,
        shopKey: created.shopKey,
        scrapeLaunched: launched,
      };
    },
  }),

  defineRadarTool({
    name: 'radar_import_hot_presets',
    title: '批量挂载内置热销品类模板',
    pack: 'tasks',
    access: 'admin',
    description:
      '按平台或赛道关键词（如「汽摩配件」「家居厨卫」「庭院园艺」「3C数码」）一键从内置 36 个四大平台热销品类库中批量导入监控榜单，已存在的会自动跳过。',
    inputSchema: z.object({
      platform: platformSchema.optional(),
      categoryGroupKeyword: z.string().trim().max(40).optional(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['temu', 'walmart', 'ebay', 'mercadolibre'], description: '可选：仅导入指定平台的热销品类' },
        categoryGroupKeyword: { type: 'string', description: '可选：按赛道词过滤，如 家居、庭院、3C、汽摩、工具、美妆、宠物、运动' },
      },
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const kw = input.categoryGroupKeyword?.trim().toLowerCase() ?? '';
      const matched = HOT_CATEGORY_PRESETS.filter((p) => {
        if (input.platform && p.platform !== input.platform) return false;
        if (kw && !p.categoryGroup.toLowerCase().includes(kw) && !p.name.toLowerCase().includes(kw)) return false;
        return true;
      });
      if (matched.length === 0) {
        return { added: 0, skipped: 0, total: 0, message: '未匹配到符合条件的热销品类模板' };
      }
      const res = await importPresetTracks(ctx.db, { keys: matched.map((m) => m.key), enabled: true });
      return { ...res, matchedNames: matched.map((m) => m.name) };
    },
  }),

  defineRadarTool({
    name: 'radar_run_track_now',
    title: '立即启动指定任务实时抓取',
    pack: 'tasks',
    access: 'admin',
    description: '传入监控任务的 trackId，立即在后台拉起反指纹浏览器或商业 API 执行实时商品采集，看板右下角将同步跳动实时抓取条数。',
    inputSchema: z.object({
      trackId: z.number().int().positive(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'integer', description: '要立即运行的任务 ID' },
      },
      required: ['trackId'],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      const ok = await runTrackNow(ctx.db, input.trackId);
      if (!ok) return { error: `任务 #${input.trackId} 不存在或已归档` };
      const cfg = await loadScraperConfig(ctx.db);
      if (cfg.engine === 'remote_worker') {
        await enqueueSingleTrackForRemoteWorker(ctx.db, input.trackId);
        return { ok: true, trackId: input.trackId, engine: 'remote_worker', message: '已派发至远程采集机队列等待抓取' };
      }
      void executeTrackRun(ctx.db, { trackId: input.trackId, triggerSource: 'manual', timeZone: ctx.timeZone }).catch(() => undefined);
      return {
        ok: true,
        trackId: input.trackId,
        engine: cfg.engine,
        message: '已在后台启动实时抓取，可在看板右下角实时查看已抓取条数',
      };
    },
  }),
];
