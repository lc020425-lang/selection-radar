import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  aiAskRequestSchema,
  aiConfigUpdateSchema,
  aiOrganizeRequestSchema,
  aiTestRequestSchema,
  batchProductCategorySchema,
  batchRunRequestSchema,
  changePasswordSchema,
  cleanViewerOpenRequestSchema,
  cleanViewerResetRequestSchema,
  exchangeRateUpdateSchema,
  importPresetsRequestSchema,
  interactiveActionSchema,
  loginRequestSchema,
  manageCategorySchema,
  productBatchWatchSchema,
  productListQuerySchema,
  productNoteUpdateSchema,
  purgeRequestSchema,
  resumePausedRequestSchema,
  runListQuerySchema,
  savedViewCreateSchema,
  settingsSchema,
  trackInputSchema,
  trackUpdateSchema,
  userCreateSchema,
  userUpdateSchema,
} from '@radar/contracts';
import { loadAiConfig, saveAiConfig, toPublicAiConfig } from './ai/config';
import {
  applyIntelCostToNote,
  askAiAnalyst,
  getAiOverview,
  getProductAiBundle,
  listAiReports,
  listProductClusters,
  listWebIntelSnapshots,
  organizeProducts,
  researchProductWebIntel,
  testAiConnection,
} from './ai/service';
import {
  SESSION_COOKIE,
  changePassword,
  login,
  logout,
  makeAdminGuard,
  makeUserGuard,
  makeWorkerGuard,
  sessionCookieOptions,
} from './auth/guards';
import { checkLoginRateLimit, clearLoginRateLimit, recordLoginFailure } from './auth/rateLimit';
import type { Config } from './config';
import type { Db } from './db';
import { withTx } from './db';
import { HttpError, badRequest, forbidden, gone, notFound, parse, tooManyRequests, unauthorized } from './http';
import { registerMcpModule } from './mcp/server';
import {
  closeAllManagedWindows,
  closeManagedWindow,
  focusManagedWindow,
  getManagedWindowRecord,
  listManagedWindows,
  shutdownAllManagedWindows,
} from './scraper/browserManager';
import { openInCleanViewer, resetCleanViewerCache } from './scraper/cleanViewer';
import { loadScraperConfig } from './scraper/config';
import {
  captureInteractiveFrame,
  closeInteractiveSession,
  dispatchInteractiveAction,
  getManagedSession,
  isSessionRecentlyClosed,
} from './scraper/interactive';
import { enqueueSingleTrackForRemoteWorker } from './scraper/remoteWorker';
import { registerScraperModule } from './scraper/routes';
import { cancelBatchTrackRuns, enqueueBatchTrackRuns, executeTrackRun, resumePausedBatchRuns } from './scraper/service';
import {
  archiveTrack,
  createTrack,
  getOverview,
  getTrack,
  importPresetTracks,
  listRuns,
  listTracks,
  runTrackNow,
  updateTrack,
} from './services/catalog';
import { batchWatch, exportProductsCsv, getProductDetail, listProducts, updateProductNote } from './services/products';
import { getCategoriesSummary, manageCustomCategories, reclassifyAllCategories, setProductsCategory } from './services/categories';
import { cancelRun } from './services/runs';
import { deleteSavedView, listSavedViews, upsertSavedView } from './services/savedViews';
import { getSettings, loadRates, logEvent, saveSettings } from './services/settings';
import { listShops } from './services/shops';
import { createUser, deleteUser, listUsers, updateUser } from './services/users';

import { registerWeekly } from './weekly';

export const VERSION = '3.0.0';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const uuidParam = z.object({ id: z.string().uuid() });

export interface AppDeps {
  db: Db;
  config: Config;
}

export async function buildApp({ db, config }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    trustProxy: config.trustProxy,
    bodyLimit: 15 * 1024 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
  });

  await app.register(cookie);

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    const status = err.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: 'bad_request', message: err.message });
    }
    req.log.error(err);
    if (process.env.NODE_ENV === 'test') console.error('[500]', req.method, req.url, err);
    return reply.status(500).send({ error: 'internal', message: '服务器内部错误' });
  });

  const requireUser = makeUserGuard(db);
  const requireAdmin = makeAdminGuard(db);
  const requireWorker = makeWorkerGuard(db, config);

  // ------------------------------------------------------------ 内置反指纹采集引擎 & 远程专用采集机 Hub & 独立代理池模块
  registerWeekly(app, db, config);
  await registerScraperModule(app, { db, config, requireAdmin, requireWorker });

  // ------------------------------------------------------------ 选品工作台标准 MCP 服务总线（Streamable HTTP + Codex 接入）
  await registerMcpModule(app, { db, config, requireUser });

  // ------------------------------------------------------------ 公开健康检查与登录
  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, service: 'selection-radar', version: VERSION };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = parse(loginRequestSchema, req.body);
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const rl = checkLoginRateLimit(clientIp, body.username);
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSec));
      throw tooManyRequests(`登录失败次数过多，请 ${Math.ceil(rl.retryAfterSec / 60)} 分钟后再试`);
    }
    const session = await login(db, body.username, body.password, config.sessionDays);
    if (!session) {
      recordLoginFailure(clientIp, body.username);
      throw unauthorized('用户名或密码不正确');
    }
    clearLoginRateLimit(clientIp, body.username);
    reply.setCookie(SESSION_COOKIE, session.token, sessionCookieOptions(req, config, session.expiresAt));
    return session.me;
  });

  // ------------------------------------------------------------ 普通用户 + 管理员共享接口（看选品数据 & 使用 AI 分析）
  await app.register(async (r) => {
    r.addHook('preHandler', requireUser);

    r.get('/api/auth/me', async (req) => req.user!);

    r.post('/api/auth/logout', async (req, reply) => {
      await logout(db, req.cookies[SESSION_COOKIE]);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    });

    r.post('/api/auth/password', async (req, reply) => {
      const body = parse(changePasswordSchema, req.body);
      if (!(await changePassword(db, req.user!.id, body.currentPassword, body.newPassword))) throw badRequest('当前密码不正确');
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    });

    // 商品列表、详情、导出与个人关注/备注/毛利试算（按 req.user.id 租户隔离）
    r.get('/api/products', async (req) =>
      listProducts(db, req.user!.id, parse(productListQuerySchema, req.query), await getSettings(db)),
    );

    r.get('/api/products/export.csv', async (req, reply) => {
      const csv = await exportProductsCsv(db, req.user!.id, parse(productListQuerySchema, req.query), await getSettings(db));
      const name = `selection-radar-${new Date().toISOString().slice(0, 10)}.csv`;
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}"`).send(csv);
    });

    r.post('/api/products/watch', async (req) => {
      const body = parse(productBatchWatchSchema, req.body);
      return { updated: await batchWatch(db, req.user!.id, body.ids, body.watch) };
    });

    r.get('/api/categories', async (req) => getCategoriesSummary(db, req.user!.id));

    r.post('/api/products/category', async (req) => {
      const body = parse(batchProductCategorySchema, req.body ?? {});
      return setProductsCategory(db, body.ids, body.category);
    });

    r.post('/api/categories', async (req) => {
      const body = parse(manageCategorySchema, req.body ?? {});
      return manageCustomCategories(db, body);
    });

    // 用户自定义快捷选品视图（严格按 req.user.id 租户隔离）
    r.get('/api/discover/views', async (req) => listSavedViews(db, req.user!.id));

    r.post('/api/discover/views', async (req) => {
      const body = parse(savedViewCreateSchema, req.body ?? {});
      return upsertSavedView(db, req.user!.id, body);
    });

    r.delete('/api/discover/views/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await deleteSavedView(db, req.user!.id, id))) throw notFound('视图不存在');
      return { ok: true };
    });

    r.get('/api/products/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const detail = await getProductDetail(db, req.user!.id, id, await loadRates(db));
      if (!detail) throw notFound('商品不存在');
      return detail;
    });

    r.patch('/api/products/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const isAdmin = req.user!.role === 'admin';
      if (!(await updateProductNote(db, req.user!.id, isAdmin, id, parse(productNoteUpdateSchema, req.body)))) {
        throw notFound('商品不存在');
      }
      return getProductDetail(db, req.user!.id, id, await loadRates(db));
    });

    // 竞品店铺雷达（普通用户与管理员共享；不含底层代理与节点敏感信息）
    r.get('/api/shops', async () => listShops(db));

    // 榜单只读列表（供「选品库」按榜单筛选；普通用户自动隐去底层代理与运行细节）
    r.get('/api/tracks', async (req) => {
      const tracks = await listTracks(db);
      if (req.user!.role === 'admin') return tracks;
      return tracks.map((t) => ({
        ...t,
        accountId: null,
        accountName: null,
        proxyId: null,
        proxyName: null,
        proxyLabel: null,
        hasCustomProxy: false,
        lastRun: null,
      }));
    });

    // 汇率只读（供毛利试算与多币种展示）
    r.get('/api/exchange-rates', async () => {
      const { rows } = await db.query('SELECT currency, usd_per_unit, updated_at FROM exchange_rates ORDER BY currency');
      return rows.map((x) => ({ currency: String(x.currency).trim(), usdPerUnit: x.usd_per_unit, updatedAt: new Date(x.updated_at).toISOString() }));
    });

    // AI 智选工作台（支持本地 Codex MCP Agent + 内置模型联网双引擎；普通用户按角色裁剪只读/工作台 MCP 工具）
    r.get('/api/ai/overview', async (req) => getAiOverview(db, req.user!.role));
    r.post('/api/ai/organize', async (req) => {
      const body = parse(aiOrganizeRequestSchema, req.body ?? {});
      const out = await organizeProducts(db, body);
      await logEvent(db, {
        kind: 'ai.organize',
        actor: req.user!.username,
        message: `AI 结构化清洗 ${out.profiled} 个商品，重聚合成 ${out.clusters} 个同款簇`,
      });
      return out;
    });
    r.get('/api/ai/clusters', async (req) => {
      const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
      return listProductClusters(db, limit);
    });
    r.get('/api/ai/intel', async (req) => {
      const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
      return listWebIntelSnapshots(db, limit);
    });
    r.get('/api/ai/reports', async (req) => {
      const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }), req.query);
      return listAiReports(db, req.user!.id, req.user!.role === 'admin', limit);
    });
    r.post('/api/ai/ask', async (req) => {
      const body = parse(aiAskRequestSchema, req.body);
      const addr = app.server.listening ? app.server.address() : null;
      const boundPort = addr && typeof addr === 'object' && addr.port ? addr.port : undefined;
      return askAiAnalyst(
        db,
        { id: req.user!.id, username: req.user!.username, role: req.user!.role },
        body,
        { serverPort: boundPort },
      );
    });
    r.get('/api/ai/products/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      return getProductAiBundle(db, id);
    });
    r.post('/api/ai/products/:id/research', async (req) => {
      const { id } = parse(idParam, req.params);
      const { forceRefresh } = parse(z.object({ forceRefresh: z.boolean().optional() }), req.body ?? {});
      return researchProductWebIntel(db, id, { forceRefresh });
    });
    r.post('/api/ai/products/:id/apply-cost', async (req) => {
      const { id } = parse(idParam, req.params);
      return applyIntelCostToNote(db, req.user!.id, id);
    });

    // 纯净反指纹看品窗口 & 统一内置浏览器窗口生命周期控制
    const previewSessionParam = z.object({ sessionId: z.string().min(8).max(120) });
    const windowIdParam = z.object({ windowId: z.string().min(4).max(80) });
    const forceQuerySchema = z.object({
      force: z.preprocess((v) => v === '1' || v === 'true' || v === true, z.boolean().default(false)),
    });

    r.post('/api/browser/open', async (req) => {
      const body = parse(cleanViewerOpenRequestSchema, req.body ?? {});
      return openInCleanViewer(db, body, { isAdmin: req.user!.role === 'admin' });
    });

    r.post('/api/browser/reset', async (req) => {
      const body = parse(cleanViewerResetRequestSchema, req.body ?? {});
      const res = await resetCleanViewerCache(body.site);
      return { ok: true, ...res };
    });

    r.get('/api/browser/windows', async (req) => {
      const isAdmin = req.user!.role === 'admin';
      return { windows: listManagedWindows(isAdmin ? undefined : { kinds: ['viewer'] }) };
    });

    r.post('/api/browser/windows/:windowId/focus', async (req) => {
      const { windowId } = parse(windowIdParam, req.params);
      const record = getManagedWindowRecord(windowId);
      if (record && record.kind !== 'viewer' && req.user!.role !== 'admin') {
        throw forbidden('仅管理员可置顶该浏览器窗口');
      }
      const win = await focusManagedWindow(windowId);
      return { ok: true as const, window: win };
    });

    r.delete('/api/browser/windows/:windowId', async (req) => {
      const { windowId } = parse(windowIdParam, req.params);
      const { force } = parse(forceQuerySchema, req.query ?? {});
      const record = getManagedWindowRecord(windowId);
      if (record && record.kind !== 'viewer' && req.user!.role !== 'admin') {
        throw forbidden('仅管理员可关闭该浏览器窗口');
      }
      return closeManagedWindow(windowId, { force });
    });

    r.post('/api/browser/windows/close-all', async (req) => {
      const { force } = parse(z.object({ force: z.boolean().optional().default(false) }), req.body ?? {});
      const isAdmin = req.user!.role === 'admin';
      return closeAllManagedWindows({ kinds: isAdmin ? undefined : ['viewer'], force });
    });

    r.get('/api/browser/sessions/:sessionId/frame', async (req) => {
      const { sessionId } = parse(previewSessionParam, req.params);
      const s = getManagedSession(sessionId);
      if (!s) {
        if (isSessionRecentlyClosed(sessionId)) {
          throw gone('浏览器窗口已关闭，当前交互会话已结束', 'session_closed');
        }
        throw notFound('纯净浏览会话已关闭或已超时');
      }
      if (s.purpose !== 'preview' && req.user!.role !== 'admin') throw forbidden('仅管理员可操作该会话');
      return captureInteractiveFrame(sessionId);
    });

    r.post('/api/browser/sessions/:sessionId/action', async (req) => {
      const { sessionId } = parse(previewSessionParam, req.params);
      const s = getManagedSession(sessionId);
      if (!s) {
        if (isSessionRecentlyClosed(sessionId)) {
          throw gone('浏览器窗口已关闭，当前交互会话已结束', 'session_closed');
        }
        throw notFound('纯净浏览会话已关闭或已超时');
      }
      if (s.purpose !== 'preview' && req.user!.role !== 'admin') throw forbidden('仅管理员可操作该会话');
      return dispatchInteractiveAction(sessionId, parse(interactiveActionSchema, req.body ?? {}));
    });

    r.delete('/api/browser/sessions/:sessionId', async (req) => {
      const { sessionId } = parse(previewSessionParam, req.params);
      const s = getManagedSession(sessionId);
      if (!s) return { ok: true };
      if (s.purpose !== 'preview' && req.user!.role !== 'admin') throw forbidden('仅管理员可关闭该会话');
      await closeInteractiveSession(sessionId);
      return { ok: true };
    });
  });

  // ------------------------------------------------------------ 管理员专属接口（用户管理、采集控制、AI接口密钥、系统配置）
  await app.register(async (r) => {
    r.addHook('preHandler', requireAdmin);

    // 多租户账号与权限管理
    r.get('/api/admin/users', async () => listUsers(db));
    r.post('/api/admin/users', async (req, reply) => {
      const created = await createUser(db, parse(userCreateSchema, req.body ?? {}));
      await logEvent(db, {
        kind: 'user.created',
        actor: req.user!.username,
        message: `新建账号「${created.username}」（角色：${created.role === 'admin' ? '管理员' : '普通用户'}）`,
      });
      return reply.status(201).send(created);
    });
    r.patch('/api/admin/users/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const body = parse(userUpdateSchema, req.body ?? {});
      const updated = await updateUser(db, id, body, req.user!.id);
      await logEvent(db, {
        kind: 'user.updated',
        actor: req.user!.username,
        message: `更新账号「${updated.username}」（角色：${updated.role}，状态：${updated.enabled ? '启用' : '停用'}${body.newPassword ? '，已重置密码' : ''}）`,
      });
      return updated;
    });
    r.delete('/api/admin/users/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await deleteUser(db, id, req.user!.id))) throw notFound('账号不存在');
      await logEvent(db, {
        kind: 'user.deleted',
        actor: req.user!.username,
        message: `删除账号 #${id}`,
      });
      return { ok: true };
    });

    // 采集总览、任务增删改与运行控制
    r.get('/api/overview', async () => getOverview(db, config.timeZone, Boolean(config.translatorUrl)));

    r.post('/api/categories/reclassify', async (req) => {
      const out = await reclassifyAllCategories(db, req.user!.id);
      await logEvent(db, {
        kind: 'categories.reclassify',
        actor: req.user!.username,
        message: `全库规则重算类目：更新 ${out.tracksUpdated} 个榜单、${out.productsUpdated} 个商品`,
      });
      return out;
    });

    r.post('/api/tracks', async (req, reply) => {
      const track = await createTrack(db, parse(trackInputSchema, req.body));
      await logEvent(db, { kind: 'track.created', actor: req.user!.username, message: `新建任务：${track.name}`, detail: { id: track.id } });
      return reply.status(201).send(track);
    });
    r.post('/api/tracks/import-presets', async (req) => {
      const body = parse(importPresetsRequestSchema, req.body ?? {});
      const out = await importPresetTracks(db, body);
      if (out.added > 0) {
        await logEvent(db, {
          kind: 'track.presets_imported',
          actor: req.user!.username,
          message: `批量导入热门品类监控：新增 ${out.added} 个榜单（跳过已存在 ${out.skipped} 个）`,
        });
      }
      return out;
    });
    r.post('/api/tracks/run-batch', async (req) => {
      const body = parse(batchRunRequestSchema, req.body ?? {});
      const out = await enqueueBatchTrackRuns(db, body, config.timeZone);
      if (out.enqueued > 0) {
        await logEvent(db, {
          kind: 'track.batch_started',
          actor: req.user!.username,
          message: `启动批量巡检抓取：新入队 ${out.enqueued} 个监控链接`,
        });
      }
      return out;
    });
    r.post('/api/tracks/cancel-batch', async (req) => {
      const status = await cancelBatchTrackRuns(db);
      await logEvent(db, {
        kind: 'track.batch_cancelled',
        actor: req.user!.username,
        message: '手动中止批量巡检队列',
      });
      return { ok: true, status };
    });
    r.post('/api/tracks/resume-paused', async (req) => {
      const body = parse(resumePausedRequestSchema, req.body ?? {});
      const out = await resumePausedBatchRuns(db, { platform: body.platform, timeZone: config.timeZone });
      if (out.resumed > 0) {
        await logEvent(db, {
          kind: 'track.batch_resumed',
          actor: req.user!.username,
          message: `恢复续跑风控熔断挂起任务：重新入队 ${out.resumed} 个${body.platform ? ` (${body.platform.toUpperCase()})` : ''} 监控链接`,
        });
      }
      return out;
    });
    r.get('/api/tracks/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      return (await getTrack(db, id)) ?? Promise.reject(notFound('任务不存在'));
    });
    r.patch('/api/tracks/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      return (await updateTrack(db, id, parse(trackUpdateSchema, req.body))) ?? Promise.reject(notFound('任务不存在'));
    });
    r.delete('/api/tracks/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await archiveTrack(db, id))) throw notFound('任务不存在');
      return { ok: true };
    });
    r.post('/api/tracks/:id/run-now', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await runTrackNow(db, id))) throw notFound('任务不存在');

      const scraperCfg = await loadScraperConfig(db);
      if (scraperCfg.engine === 'remote_worker') {
        await enqueueSingleTrackForRemoteWorker(db, id);
        return { ok: true, started: true, engine: 'remote_worker' };
      }

      void executeTrackRun(db, { trackId: id, triggerSource: 'manual', timeZone: config.timeZone }).catch((err) => {
        app.log.error({ err, trackId: id }, 'executeTrackRun failed');
      });
      return { ok: true, started: true, engine: scraperCfg.engine };
    });

    r.get('/api/runs', async (req) => listRuns(db, parse(runListQuerySchema, req.query)));
    r.post('/api/runs/:id/cancel', async (req) => {
      const { id } = parse(uuidParam, req.params);
      return { ok: await cancelRun(db, id) };
    });

    // 系统设置、汇率修改与审计日志
    r.get('/api/settings', async () => getSettings(db));
    r.put('/api/settings', async (req) => {
      const value = parse(settingsSchema, req.body);
      if (value.collector.pacing.scrollMinPx > value.collector.pacing.scrollMaxPx) throw badRequest('最小滚动距离不能大于最大值');
      if (value.collector.pacing.waitMinMs > value.collector.pacing.waitMaxMs) throw badRequest('最短等待不能大于最长等待');
      const saved = await saveSettings(db, value);
      await db.query('INSERT INTO metric_queue (product_id) SELECT id FROM products ON CONFLICT DO NOTHING');
      return saved;
    });

    r.put('/api/exchange-rates', async (req) => {
      const body = parse(exchangeRateUpdateSchema, req.body);
      await withTx(db, async (tx) => {
        for (const rate of body.rates) {
          await tx.query(
            `INSERT INTO exchange_rates (currency, usd_per_unit, updated_at) VALUES ($1, $2, now())
             ON CONFLICT (currency) DO UPDATE SET usd_per_unit = EXCLUDED.usd_per_unit, updated_at = now()`,
            [rate.currency, rate.usdPerUnit],
          );
        }
        await tx.query(
          `UPDATE products p SET price_usd = round(p.price * er.usd_per_unit, 2)
           FROM exchange_rates er WHERE er.currency = p.currency AND p.price IS NOT NULL AND er.currency = ANY($1::text[])`,
          [body.rates.map((x) => x.currency)],
        );
      });
      return { ok: true };
    });

    r.get('/api/events', async () => {
      const { rows } = await db.query('SELECT id, at, level, kind, actor, message, detail FROM events ORDER BY at DESC LIMIT 100');
      return rows.map((e) => ({ ...e, at: new Date(e.at).toISOString() }));
    });

    // AI 模型网关与密钥配置（仅管理员可见可改）
    r.get('/api/ai/config', async () => toPublicAiConfig(await loadAiConfig(db)));
    r.put('/api/ai/config', async (req) => {
      const res = await saveAiConfig(db, parse(aiConfigUpdateSchema, req.body));
      await logEvent(db, { kind: 'ai.config', actor: req.user!.username, message: `更新 AI 模型（${res.model} · 插件 ${res.searchPlugin}）` });
      return res;
    });
    r.post('/api/ai/test', async (req) => testAiConnection(db, parse(aiTestRequestSchema, req.body ?? {})));

    // 清空采集数据（保留任一租户有关注/备注/标签/成本的商品）
    r.post('/api/maintenance/purge', async (req) => {
      parse(purgeRequestSchema, req.body);
      const result = await withTx(db, async (tx) => {
        await tx.query(`UPDATE runs SET cancel_requested = TRUE WHERE status = 'leased'`);
        const { rowCount } = await tx.query(
          `DELETE FROM products p WHERE p.category_manual IS NULL AND NOT EXISTS (
             SELECT 1 FROM product_notes n WHERE n.product_id = p.id
               AND (n.watch IS NOT NULL OR n.note IS NOT NULL OR cardinality(n.tags) > 0 OR n.supply_cost_cny IS NOT NULL))`,
        );
        await tx.query('DELETE FROM observations');
        await tx.query('DELETE FROM run_ranks');
        await tx.query('DELETE FROM product_daily');
        await tx.query('DELETE FROM product_clusters');
        await tx.query('DELETE FROM web_intel_snapshots WHERE product_id IS NULL');
        await tx.query('DELETE FROM ai_reports');
        await tx.query(`DELETE FROM runs WHERE status <> 'leased'`);
        await tx.query('UPDATE tracks SET next_due_at = now(), fail_streak = 0');
        await tx.query('INSERT INTO metric_queue (product_id) SELECT id FROM products ON CONFLICT DO NOTHING');
        return rowCount ?? 0;
      });
      await logEvent(db, { level: 'warn', kind: 'maintenance.purge', actor: req.user!.username, message: `清空采集数据，删除 ${result} 个商品` });
      return { deletedProducts: result };
    });
  });

  // ------------------------------------------------------------ 前端静态文件
  if (existsSync(path.join(config.publicDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.publicDir,
      wildcard: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-store');
      },
    });
    if (existsSync(path.join(config.publicDir, 'assets'))) {
      await app.register(fastifyStatic, {
        root: path.join(config.publicDir, 'assets'),
        prefix: '/assets/',
        decorateReply: false,
        maxAge: '30d',
        immutable: true,
      });
    }
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/')) {
        return reply.header('Cache-Control', 'no-store').sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not_found', message: '接口不存在' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not_found', message: '接口不存在' }));
  }

  app.addHook('onClose', async () => {
    await shutdownAllManagedWindows();
  });

  return app;
}
