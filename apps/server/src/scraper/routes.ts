import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  accountCookieImportSchema,
  batchInitAccountsSchema,
  cdpTestRequestSchema,
  finishReasonSchema,
  gateTypeSchema,
  interactiveActionSchema,
  observationSchema,
  observationSourceSchema,
  platformAccountCreateSchema,
  platformAccountUpdateSchema,
  platformSchema,
  proxyCreateSchema,
  proxyResetCooldownsInputSchema,
  proxySubscriptionCreateSchema,
  proxySubscriptionUpdateSchema,
  proxyUpdateSchema,
  resumePausedRequestSchema,
  scraperConfigUpdateSchema,
  scraperTestRequestSchema,
} from '@radar/contracts';
import { legacyWorkerDisabled, type Config } from '../config';
import type { Db } from '../db';
import { badRequest, forbidden, notFound, parse } from '../http';
import { logEvent } from '../services/settings';
import {
  batchInitPlatformAccounts,
  createPlatformAccount,
  deletePlatformAccount,
  finishAccountLoginSession,
  importAccountCookies,
  listPlatformAccounts,
  resetAccountReady,
  startAccountLoginSession,
  updatePlatformAccount,
} from './accounts';
import { loadScraperConfig, saveScraperConfig, toPublicScraperConfig } from './config';
import { testCdpChromeConnection } from './browserManager';
import { clearGateEvents, listGateEvents, readGateScreenshot, sendGateWebhookAlert, validateSafeWebhookUrl } from './gateCenter';
import {
  captureInteractiveFrame,
  dispatchInteractiveAction,
  listInteractiveSessions,
  markVerifySessionOutcome,
} from './interactive';
import {
  getWorkerBridgeStatus,
  handleWorkerFinishReport,
  handleWorkerGateReport,
  handleWorkerProgressReport,
  leaseNextTaskForWorker,
  recordWorkerHeartbeat,
  testWorkerHubConnection,
} from './remoteWorker';
import {
  createProxies,
  deleteProxy,
  listProxies,
  resetProxyCooldowns,
  resumePausedBatchRuns,
  testProxyById,
  testScraperEngine,
  updateProxy,
} from './service';
import {
  createAndSyncProxySubscription,
  deleteProxySubscription,
  listProxySubscriptions,
  probeAllProxiesHealth,
  syncProxySubscriptionById,
  updateProxySubscription,
} from './subscriptions';

const idParam = z.object({ id: z.coerce.number().int().positive() });
const sessionParam = z.object({ sessionId: z.string().min(8).max(120) });

export async function registerScraperModule(
  app: FastifyInstance,
  deps: {
    db: Db;
    config: Config;
    requireAdmin: (req: FastifyRequest) => Promise<void>;
    requireWorker: (req: FastifyRequest) => Promise<void>;
  },
): Promise<void> {
  const { db, config, requireAdmin, requireWorker } = deps;

  // ------------------------------------------------------------ 远程专用采集机（Worker ↔ 云端主库 Hub 通信通道，Bearer srw_...）
  await app.register(async (w) => {
    w.addHook('preHandler', async (req) => {
      if (legacyWorkerDisabled(config)) throw forbidden('旧远程采集入口已禁用');
      await requireWorker(req);
    });

    w.post('/api/worker/heartbeat', async (req) => {
      const body = parse(
        z.object({
          workerId: z.string().min(3).max(80),
          label: z.string().min(1).max(80),
          hostname: z.string().min(1).max(120),
          platformOs: z.string().min(1).max(120),
          activeRuns: z.number().int().min(0).default(0),
          accountCount: z.number().int().min(0).default(0),
          proxyCount: z.number().int().min(0).default(0),
        }),
        req.body ?? {},
      );
      return { ok: true, workers: recordWorkerHeartbeat(body) };
    });

    w.post('/api/worker/lease', async (req) => {
      const body = parse(
        z.object({
          workerId: z.string().min(3).max(80),
          workerLabel: z.string().min(1).max(80),
          busyPlatforms: z.array(platformSchema).default([]),
        }),
        req.body ?? {},
      );
      return leaseNextTaskForWorker(db, body);
    });

    // Weekly run IDs never accept legacy incremental or passive writes.
    w.addHook('preHandler', async (req) => {
      const body = req.body as { runId?: unknown; trackId?: unknown } | null;
      const run = z.string().uuid().safeParse(body?.runId);
      const track = z.number().int().positive().safe().safeParse(body?.trackId);
      if (!run.success && !track.success) return;
      const blocked = await db.query(
        `SELECT 1 FROM weekly_tasks WHERE run_id = $1
         UNION ALL SELECT 1 FROM tracks WHERE id = $2 AND weekly_executor IS NOT NULL LIMIT 1`,
        [run.data ?? null, track.data ?? null],
      );
      if (blocked.rowCount) throw forbidden('请使用周任务接口');
    });

    w.post('/api/worker/progress', async (req) => {
      const body = parse(
        z.object({
          runId: z.string().uuid(),
          state: z.enum(['opening', 'collecting', 'blocked']),
          page: z.number().int().min(1),
          scrolls: z.number().int().min(0),
          observed: z.number().int().min(0),
          message: z.string().max(500),
          recentItems: z
            .array(z.object({ id: z.string(), title: z.string(), price: z.string().nullable() }))
            .max(10)
            .default([]),
          workerNodeSummary: z.string().max(160).optional(),
          batchItems: z
            .object({
              platform: platformSchema,
              site: z.string().min(2).max(4),
              source: observationSourceSchema,
              pageUrl: z.string().max(1500),
              items: z.array(observationSchema).max(500),
            })
            .optional(),
        }),
        req.body ?? {},
      );
      return handleWorkerProgressReport(db, config.timeZone, body);
    });

    w.post('/api/worker/gate', async (req) => {
      const body = parse(
        z.object({
          runId: z.string().uuid().nullable().optional(),
          trackId: z.number().int().nullable().optional(),
          trackName: z.string().max(200).nullable().optional(),
          accountLabel: z.string().max(120).nullable().optional(),
          platform: platformSchema,
          site: z.string().min(2).max(4),
          gateType: gateTypeSchema,
          triggerUrl: z.string().max(1500),
          pageTitle: z.string().max(300).nullable().optional(),
          message: z.string().max(500),
          jpegBase64: z.string().max(4_000_000).nullable().optional(),
        }),
        req.body ?? {},
      );
      return handleWorkerGateReport(db, body);
    });

    w.post('/api/worker/finish', async (req) => {
      const body = parse(
        z.object({
          runId: z.string().uuid(),
          trackId: z.number().int().positive(),
          platform: platformSchema,
          site: z.string().min(2).max(4),
          source: observationSourceSchema,
          pageUrl: z.string().max(1500),
          pages: z.number().int().min(0),
          reason: finishReasonSchema,
          message: z.string().max(600).nullable(),
          remainingItems: z.array(observationSchema).max(1500).default([]),
          workerNodeSummary: z.string().max(160).optional(),
          exitLabel: z.string().max(180).optional(),
        }),
        req.body ?? {},
      );
      return handleWorkerFinishReport(db, config.timeZone, body);
    });
  });

  await app.register(async (r) => {
    r.addHook('preHandler', requireAdmin);
    const localRoutes = new Set([
      '/api/scraper/test', '/api/scraper/test-cdp', '/api/accounts/:id/login-session', '/api/accounts/:id/import-cookies',
    ]);
    r.addHook('preHandler', async (req) => {
      if (config.disableLocalScraper && localRoutes.has(req.routeOptions.url ?? '')) throw forbidden('本机采集已禁用');
    });

    // 采集引擎配置与测试
    r.get('/api/scraper/config', async () =>
      toPublicScraperConfig(await loadScraperConfig(db), legacyWorkerDisabled(config)),
    );

    r.put('/api/scraper/config', async (req) => {
      const body = parse(scraperConfigUpdateSchema, req.body ?? {});
      if (legacyWorkerDisabled(config) && (body.rotateHubWorkerToken || body.workerToken || body.workerBridgeEnabled))
        throw forbidden('旧远程采集入口已禁用');
      const saved = await saveScraperConfig(db, body);
      await logEvent(db, {
        kind: 'settings.scraper',
        actor: req.user!.username,
        message: `更新采集引擎配置（引擎：${saved.engine}，自动定时：${saved.autoSchedule ? '开' : '关'}，远程领单桥接：${saved.workerBridgeEnabled ? '开启' : '关闭'}）`,
      });
      return toPublicScraperConfig(saved, legacyWorkerDisabled(config));
    });

    r.get('/api/scraper/worker-status', async () => getWorkerBridgeStatus(db));

    r.post('/api/scraper/test-worker-hub', async (req) => {
      if (legacyWorkerDisabled(config)) throw forbidden('旧远程采集入口已禁用');
      const body = parse(
        z.object({
          workerHubUrl: z.string().trim().max(500).optional(),
          workerToken: z.string().trim().max(240).optional(),
          workerLabel: z.string().trim().max(80).optional(),
        }),
        req.body ?? {},
      );
      return testWorkerHubConnection(db, body);
    });

    r.post('/api/scraper/test', async (req) => {
      const body = parse(scraperTestRequestSchema, req.body ?? {});
      return testScraperEngine(db, body);
    });

    r.post('/api/scraper/test-cdp', async (req) => {
      const body = parse(cdpTestRequestSchema, req.body ?? {});
      const cfg = await loadScraperConfig(db);
      return testCdpChromeConnection(body.endpoint || cfg.temuCdpEndpoint);
    });

    // 独立代理 IP 池管理
    r.get('/api/proxies', async () => listProxies(db));

    r.post('/api/proxies', async (req, reply) => {
      const body = parse(proxyCreateSchema, req.body ?? {});
      const rows = await createProxies(db, body);
      await logEvent(db, {
        kind: 'proxy.created',
        actor: req.user!.username,
        message: `新增 ${rows.length} 条代理 IP`,
      });
      return reply.status(201).send(rows);
    });

    r.patch('/api/proxies/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const updated = await updateProxy(db, id, parse(proxyUpdateSchema, req.body ?? {}));
      if (!updated) throw notFound('代理不存在');
      return updated;
    });

    r.delete('/api/proxies/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await deleteProxy(db, id))) throw notFound('代理不存在');
      return { ok: true };
    });

    r.post('/api/proxies/:id/test', async (req) => {
      const { id } = parse(idParam, req.params);
      return testProxyById(db, id);
    });

    r.post('/api/proxies/probe-all', async (req) => {
      const { subscriptionId } = parse(
        z.object({ subscriptionId: z.coerce.number().int().positive().optional() }),
        req.body ?? {},
      );
      const out = await probeAllProxiesHealth(db, { subscriptionId });
      await logEvent(db, {
        kind: 'proxy.probed_all',
        actor: req.user!.username,
        message: `并发测速检活代理池：共检测 ${out.probed} 个节点，可用 ${out.healthy} 个，超时隔离 ${out.dead} 个`,
      });
      return out;
    });

    r.post('/api/proxies/reset-cooldowns', async (req) => {
      const body = parse(proxyResetCooldownsInputSchema, req.body ?? {});
      const out = await resetProxyCooldowns(db, body.platform);
      await logEvent(db, {
        kind: 'proxy.cooldowns_reset',
        actor: req.user!.username,
        message: body.platform
          ? `一键解除 ${body.platform.toUpperCase()} 代理冷却（共恢复 ${out.resetCount} 个节点）`
          : `一键解除全部代理冷却（共恢复 ${out.resetCount} 个节点）`,
      });
      return out;
    });

    r.post('/api/scraper/batch/resume', async (req) => {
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

    // ------------------------------------------------------------ 机场订阅拉取（Clash / Mihomo / V2Ray 多协议桥接）
    r.get('/api/proxies/subscriptions', async () => listProxySubscriptions(db));

    r.post('/api/proxies/subscriptions', async (req, reply) => {
      const body = parse(proxySubscriptionCreateSchema, req.body ?? {});
      const out = await createAndSyncProxySubscription(db, body);
      await logEvent(db, {
        kind: 'proxy.subscription_synced',
        actor: req.user!.username,
        message: `拉取机场订阅「${out.subscription.name}」：新增 ${out.added} 个、更新 ${out.updated} 个节点，实测可用 ${out.healthy} 个`,
      });
      return reply.status(201).send(out);
    });

    r.patch('/api/proxies/subscriptions/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const updated = await updateProxySubscription(db, id, parse(proxySubscriptionUpdateSchema, req.body ?? {}));
      if (!updated) throw notFound('机场订阅不存在');
      return updated;
    });

    r.post('/api/proxies/subscriptions/:id/sync', async (req) => {
      const { id } = parse(idParam, req.params);
      const out = await syncProxySubscriptionById(db, id, { probeAfterSync: true });
      await logEvent(db, {
        kind: 'proxy.subscription_synced',
        actor: req.user!.username,
        message: `刷新机场订阅「${out.subscription.name}」：新增 ${out.added} 个、更新 ${out.updated} 个、清理下线 ${out.removed} 个，可用 ${out.healthy} 个`,
      });
      return out;
    });

    r.delete('/api/proxies/subscriptions/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await deleteProxySubscription(db, id))) throw notFound('机场订阅不存在');
      await logEvent(db, {
        kind: 'proxy.subscription_deleted',
        actor: req.user!.username,
        message: `删除机场订阅 #${id} 及其关联节点`,
      });
      return { ok: true };
    });

    // ------------------------------------------------------------ 平台买家登录账号池（持久化登录态 + 固定代理）
    r.get('/api/accounts', async () => listPlatformAccounts(db));

    r.post('/api/accounts', async (req, reply) => {
      const body = parse(platformAccountCreateSchema, req.body ?? {});
      const created = await createPlatformAccount(db, body);
      await logEvent(db, {
        kind: 'account.created',
        actor: req.user!.username,
        message: `新建平台买家账号「${created.label}」（${created.platform.toUpperCase()} · ${created.site}）`,
      });
      return reply.status(201).send(created);
    });

    r.patch('/api/accounts/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      const updated = await updatePlatformAccount(db, id, parse(platformAccountUpdateSchema, req.body ?? {}));
      if (!updated) throw notFound('平台账号不存在');
      return updated;
    });

    r.delete('/api/accounts/:id', async (req) => {
      const { id } = parse(idParam, req.params);
      if (!(await deletePlatformAccount(db, id))) throw notFound('平台账号不存在');
      await logEvent(db, {
        kind: 'account.deleted',
        actor: req.user!.username,
        message: `删除平台买家账号 #${id}`,
      });
      return { ok: true };
    });

    r.post('/api/accounts/batch-init', async (req, reply) => {
      const body = parse(batchInitAccountsSchema, req.body ?? {});
      const res = await batchInitPlatformAccounts(db, body);
      await logEvent(db, {
        kind: 'account.batch_init',
        actor: req.user!.username,
        message: `批量初始化 ${body.platform.toUpperCase()} (${body.site || 'US'}) 账号槽位：新建 ${res.createdCount} 个，更新 ${res.updatedCount} 个，绑定代理 ${res.proxyBoundCount} 条`,
      });
      return reply.status(201).send(res);
    });

    r.post('/api/accounts/:id/reset-ready', async (req) => {
      const { id } = parse(idParam, req.params);
      const updated = await resetAccountReady(db, id);
      await logEvent(db, {
        kind: 'account.reset_ready',
        actor: req.user!.username,
        message: `重置账号槽位「${updated.label}」为就绪（Ready）并解除风控冷却`,
      });
      return updated;
    });

    r.post('/api/accounts/:id/login-session', async (req) => {
      const { id } = parse(idParam, req.params);
      return startAccountLoginSession(db, id);
    });

    r.post('/api/accounts/:id/import-cookies', async (req) => {
      const { id } = parse(idParam, req.params);
      const body = parse(accountCookieImportSchema, req.body ?? {});
      const res = await importAccountCookies(db, id, body.cookiesRaw);
      await logEvent(db, {
        kind: 'account.cookies_imported',
        actor: req.user!.username,
        message: `为账号「${res.account.label}」导入 ${res.importedCount} 条 Cookie`,
      });
      return res;
    });

    // ------------------------------------------------------------ 网页内嵌交互浏览器会话（登录 / 运行中途手动过验证）
    r.get('/api/scraper/sessions', async () => listInteractiveSessions());

    r.get('/api/scraper/sessions/:sessionId/frame', async (req) => {
      const { sessionId } = parse(sessionParam, req.params);
      return captureInteractiveFrame(sessionId);
    });

    r.post('/api/scraper/sessions/:sessionId/action', async (req) => {
      const { sessionId } = parse(sessionParam, req.params);
      const action = parse(interactiveActionSchema, req.body ?? {});
      return dispatchInteractiveAction(sessionId, action);
    });

    r.post('/api/scraper/sessions/:sessionId/finish-login', async (req) => {
      const { sessionId } = parse(sessionParam, req.params);
      const { saveLogin } = parse(z.object({ saveLogin: z.boolean().default(true) }), req.body ?? {});
      const res = await finishAccountLoginSession(db, sessionId, { saveLogin });
      if (saveLogin && res.account) {
        await logEvent(db, {
          kind: 'account.logged_in',
          actor: req.user!.username,
          message: `保存平台账号「${res.account.label}」登录态（共缓存 ${res.cookieCount} 条 Cookie）`,
        });
      }
      return res;
    });

    r.post('/api/scraper/sessions/:sessionId/resolve-verify', async (req) => {
      const { sessionId } = parse(sessionParam, req.params);
      const { outcome } = parse(z.object({ outcome: z.enum(['resumed', 'aborted']) }), req.body ?? {});
      markVerifySessionOutcome(sessionId, outcome);
      return { ok: true };
    });

    // ------------------------------------------------------------ 风控拦截现场截图留档与 Webhook 告警
    r.get('/api/scraper/gate-events', async (req) => {
      const q = parse(
        z.object({
          platform: platformSchema.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(60),
        }),
        req.query ?? {},
      );
      return listGateEvents(db, q);
    });

    r.delete('/api/scraper/gate-events', async (req) => {
      const out = await clearGateEvents(db);
      await logEvent(db, {
        kind: 'scraper.gate_cleared',
        actor: req.user!.username,
        message: `清空历史风控拦截记录与现场截图（共 ${out.deleted} 条）`,
      });
      return { ok: true, ...out };
    });

    r.get('/api/scraper/gate-shots/:filename', async (req, reply) => {
      const { filename } = parse(z.object({ filename: z.string().min(4).max(180) }), req.params);
      const buf = await readGateScreenshot(filename);
      if (!buf) throw notFound('风控现场截图不存在或已被清理');
      return reply
        .header('Content-Type', filename.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg')
        .header('Cache-Control', 'private, max-age=86400')
        .send(buf);
    });

    r.post('/api/scraper/test-gate-webhook', async (req) => {
      const { webhookUrl } = parse(z.object({ webhookUrl: z.string().trim().max(600).optional() }), req.body ?? {});
      const saved = await loadScraperConfig(db);
      const target = webhookUrl?.trim() || saved.gateWebhookUrl;
      if (!target) throw badRequest('请先输入飞书 / 企业微信 / 钉钉 / 自定义 Webhook 地址');
      const safeTarget = validateSafeWebhookUrl(target);
      return sendGateWebhookAlert(safeTarget, {
        platform: 'temu',
        site: 'US',
        gateType: 'verify',
        trackName: '连通性测试任务（风控告警演练）',
        accountLabel: 'TEMU-US-acc01',
        message: '这是一条来自 Selection Radar 的风控告警连通测试消息',
        triggerUrl: 'https://www.temu.com/bgn_verification.html',
      });
    });
  });
}
