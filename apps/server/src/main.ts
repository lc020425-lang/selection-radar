import { buildApp } from './app';
import { ensureAdmin } from './auth/guards';
import { legacyWorkerDisabled, loadConfig } from './config';
import { createPool, migrate } from './db';
import { startJobs } from './jobs';
import { shutdownAllManagedWindows } from './scraper/browserManager';
import { startRemoteWorkerDaemon } from './scraper/remoteWorker';
import { rebuildSubscriptionBridgeFromDb, shutdownSubscriptionBridge } from './scraper/subscriptions';
import { backfillCategories } from './services/categories';
import { seedDefaults } from './services/settings';

async function main() {
  const config = loadConfig();
  const db = createPool(config.databaseUrl);

  const applied = await migrate(db);
  if (applied.length) console.info(`[db] applied migrations: ${applied.join(', ')}`);
  await seedDefaults(db);
  const bf = await backfillCategories(db);
  if (bf.tracksUpdated || bf.productsUpdated) {
    console.info(`[db] category backfill: tracks=${bf.tracksUpdated}, products=${bf.productsUpdated}`);
  }

  // 服务进程重启后，重置上一次本进程内未跑完的内置引擎 / 商业 API 采集租约与占用状态，避免残留虚假运行态
  if (!config.disableLocalScraper) {
    await db.query(
      `UPDATE runs
     SET status = 'cancelled',
         end_reason = 'aborted',
         finished_at = NOW(),
         message = '本地服务重启，上次未结束的任务已自动重置',
         progress = '{}'::jsonb
     WHERE status = 'leased'
       AND node_id IS NULL`,
    );
    await db.query(`UPDATE proxies SET status = 'idle' WHERE status = 'busy'`);
    await db.query(`UPDATE platform_accounts SET status = 'idle' WHERE status IN ('busy', 'logging_in')`);
    await rebuildSubscriptionBridgeFromDb(db).catch(() => console.warn('[mihomo] subscription bridge skipped'));
  }
  const admin = await ensureAdmin(db, config);
  if (admin === 'created') console.info(`[auth] created admin user "${config.adminUsername}"`);
  if (admin === 'missing_password') {
    console.error('[auth] 还没有任何账号，请设置环境变量 ADMIN_PASSWORD 后重启，以创建管理员。');
  }

  const app = await buildApp({ db, config });
  const stopJobs = config.disableJobs ? () => undefined : startJobs(db, config);
  const stopWorker =
    config.disableJobs || config.disableLocalScraper || legacyWorkerDisabled(config)
      ? () => undefined : startRemoteWorkerDaemon(db);
  await app.listen({ host: config.host, port: config.port });
  console.info(`[radar] listening on http://${config.host}:${config.port}`);

  const shutdown = async (signal: string) => {
    console.info(`[radar] ${signal}, shutting down`);
    stopJobs();
    stopWorker();
    await shutdownAllManagedWindows().catch(() => undefined);
    shutdownSubscriptionBridge();
    const force = setTimeout(() => process.exit(1), 8_000);
    force.unref();
    await app.close().catch(() => undefined);
    await db.end().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[radar] fatal:', err);
  process.exit(1);
});
