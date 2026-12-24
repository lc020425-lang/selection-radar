import { planWeek } from './weekly';
import type { Config } from './config';
import type { Db } from './db';
import { reconcileProxies, scheduleDueScraperTracks } from './scraper/service';
import { refreshDueProxySubscriptions } from './scraper/subscriptions';
import { enqueueRecentProducts, processMetricQueue } from './services/metrics';
import { reapExpiredRuns } from './services/runs';
import { getSettings } from './services/settings';
import { processNextTitle, translateTitle } from './services/titles';

interface Job {
  name: string;
  everyMs: number;
  run: () => Promise<boolean | void>;
  lockId: number;
}

/** 在进程内跑后台任务。多实例部署时用 PostgreSQL 咨询锁保证同一任务只在一个实例上执行。 */
export function startJobs(db: Db, config: Config): () => void {
  let lastNightly = '';
  const jobs: Job[] = [
    {
      name: 'weekly',
      everyMs: 60_000,
      lockId: 7301109,
      run: async () => {
        if (config.weeklyEnabled) await planWeek(db, config.timeZone, config.pausedTargets);
      },
    },
    {
      name: 'reap-runs',
      everyMs: 25_000,
      lockId: 7301101,
      run: async () => {
        const n = await reapExpiredRuns(db, config.timeZone);
        await reconcileProxies(db);
        await db.query(`DELETE FROM ingest_batches WHERE created_at < now() - interval '7 days'`).catch(() => undefined);
        if (n) console.info(`[jobs] reclaimed ${n} expired run(s)`);
      },
    },
    {
      name: 'scraper-scheduler',
      everyMs: 15_000,
      lockId: 7301107,
      run: async () => {
        const n = await scheduleDueScraperTracks(db, config.timeZone);
        if (n) console.info(`[jobs] scraper: auto-launched ${n} due track(s)`);
      },
    },
    {
      name: 'metrics',
      everyMs: 3_000,
      lockId: 7301102,
      run: async () => {
        const settings = await getSettings(db);
        return (await processMetricQueue(db, settings, config.timeZone, 100)) === 100;
      },
    },
    {
      name: 'proxy-subscription-refresh',
      everyMs: 15 * 60_000,
      lockId: 7301108,
      run: async () => {
        const n = await refreshDueProxySubscriptions(db);
        if (n) console.info(`[jobs] refreshed ${n} proxy subscription(s)`);
      },
    },
    {
      name: 'nightly',
      everyMs: 10 * 60_000,
      lockId: 7301103,
      run: async () => {
        const { rows } = await db.query<{ d: string; h: number }>(
          `SELECT (now() AT TIME ZONE $1)::date::text AS d, extract(hour FROM now() AT TIME ZONE $1)::int AS h`,
          [config.timeZone],
        );
        const { d, h } = rows[0]!;
        if (d === lastNightly || h < 1) return;
        lastNightly = d;
        const n = await enqueueRecentProducts(db);
        await db.query(`DELETE FROM sessions WHERE expires_at < now()`);
        await db.query(`DELETE FROM events WHERE at < now() - interval '90 days'`);
        console.info(`[jobs] nightly: queued ${n} products for recompute`);
      },
    },
  ];

  if (config.translatorUrl) {
    jobs.push({
      name: 'titles',
      everyMs: 5_000,
      lockId: 7301104,
      run: async () => processNextTitle(db, (s) => translateTitle(config.translatorUrl, s)),
    });
  }

  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const schedule = (job: Job, ms: number) => {
    if (stopped) return;
    const t = setTimeout(() => {
      timers.delete(t);
      void tick(job);
    }, ms);
    t.unref();
    timers.add(t);
  };
  const tick = async (job: Job) => {
    let again = false;
    const client = await db.connect().catch(() => null);
    if (!client) return schedule(job, 10_000);
    try {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [job.lockId]);
      if (rows[0]?.ok) {
        try {
          again = (await job.run()) === true;
        } finally {
          await client.query('SELECT pg_advisory_unlock($1)', [job.lockId]);
        }
      }
    } catch (err) {
      console.warn(`[jobs] ${job.name}: ${(err as Error).message}`);
    } finally {
      client.release();
    }
    schedule(job, again ? 50 : job.everyMs);
  };
  for (const job of jobs) {
    if (config.disableLocalScraper && ['scraper-scheduler', 'proxy-subscription-refresh'].includes(job.name)) continue;
    schedule(job, 1_000);
  }
  return () => {
    stopped = true;
    for (const t of timers) clearTimeout(t);
  };
}
