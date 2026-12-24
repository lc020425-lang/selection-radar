import { createHash, timingSafeEqual } from 'node:crypto';
import { lease, snapshot, matchesSpec, type Spec, type Snapshot } from './weeklyContract';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { platformSchema, siteSchema } from '@radar/contracts';
import { allowedSql, policy, pausedKeys, type Config } from './config';
import { withTx, type Db, type Tx } from './db';
import { parse, badRequest, conflict, forbidden, unauthorized, HttpError } from './http';
import { ingestInTransaction } from './services/ingest';
import { computeRunRanks } from './services/runs';
import { getSettings, loadRates, logEvent } from './services/settings';
import { isMarketPaused, lockMarket, marketPausedSql, pauseMarket, pausedMarkets, resumeMarket } from './marketPause';

const week = "date_trunc('week',clock_timestamp() AT TIME ZONE $1)::date";
const spec = `jsonb_build_object('platform', t.platform, 'site', t.site, 'url', t.url,
  'targetCount', t.target_count, 'expected', coalesce(t.weekly_size,t.target_count),
  'maxPages', t.max_pages, 'kind', t.kind, 'shopKey', t.shop_key)`;
const eligible = `t.enabled AND t.archived_at IS NULL AND t.weekly_executor IS NOT NULL
  AND NOT EXISTS (SELECT FROM runs r WHERE r.track_id=t.id AND r.status='leased')`;

export async function planWeek(db: Db, timeZone: string, paused = policy(db).pausedTargets) {
  await db.query(
    `INSERT INTO weekly_tasks (week_start,track_id,executor,worker,spec)
 SELECT ${week},t.id,t.weekly_executor,t.weekly_worker,${spec} FROM tracks t
 WHERE ${eligible} AND ${allowedSql('t', '$2')} ORDER BY t.id ON CONFLICT (week_start,track_id) DO NOTHING`,
    [timeZone, pausedKeys({ pausedTargets: paused })],
  );
}

const workerSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    executor: z.enum(['agent', 'yingdao']),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Worker = z.infer<typeof workerSchema>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function publish(tx: Tx, zone: string, s: Spec, data: Snapshot) {
  const { runId, trackId, platform, site, pageUrl, source, items } = data;
  if (!matchesSpec(s, data)) throw badRequest('快照与轨道或预定榜单不匹配');

  await tx.query(
    `INSERT INTO runs(id,track_id,platform,site,status,target_count,lease_expires_at)
 SELECT run_id,track_id,$2,$3,'leased',$4,expires_at FROM weekly_tasks WHERE run_id=$1`,
    [runId, platform, site, s.targetCount],
  );
  const result = await ingestInTransaction(
    tx,
    { runId, platform, site, pageUrl, source, items, capturedAt: new Date().toISOString() },
    { nodeId: 0, timeZone: zone, passiveEnabled: false, rates: await loadRates(tx) },
  );
  if (result.runAccepted !== items.length || (await computeRunRanks(tx, runId, zone)) !== items.length)
    throw conflict('排名数量不匹配');
  // Refresh products that dropped off even after a skipped week.
  await tx.query(
    `INSERT INTO metric_queue(product_id)
 SELECT product_id FROM run_ranks WHERE run_id=(
 SELECT id FROM runs WHERE track_id=$1 AND status='succeeded' ORDER BY finished_at DESC LIMIT 1)
 ON CONFLICT DO NOTHING`,
    [trackId],
  );
  await tx.query(`UPDATE runs SET status='succeeded', finished_at=clock_timestamp(),pages=$2 WHERE id=$1`, [
    runId,
    Math.max(...items.map((o) => o.position.page)),
  ]);
}

const current = `q.week_start=${week} AND q.worker=$2 AND q.executor=$3
 AND t.id=q.track_id AND t.weekly_worker=q.worker AND t.weekly_executor=q.executor
 AND q.spec=${spec} AND ${eligible}`;
const duration = (w: Worker) =>
  w.executor === 'agent' ? "clock_timestamp()+interval '5 minutes'" : "clock_timestamp()+interval '15 minutes'";
const claimRequestSchema = z.object({ excludePlatforms: z.array(platformSchema).max(10).default([]) }).strict();
const failRequestSchema = lease
  .extend({
    reasonCode: z
      .string()
      .regex(/^[a-z0-9_:-]{1,64}$/)
      .optional(),
    permanent: z.boolean().default(false),
    retryAfterSeconds: z.number().int().min(0).max(604800).optional(),
  })
  .strict();

async function claim(db: Db, zone: string, w: Worker, exclude: string[]) {
  // Keep platform cooldown separate from a single market's durable hold. An empty
  // claim must tell drain whether another site can run after its normal cooldown.
  const claimable = `${current} AND q.outcome IS NULL AND (q.expires_at IS NULL OR q.expires_at<=clock_timestamp())
    AND (q.retry_after IS NULL OR q.retry_after<=clock_timestamp())
    AND ${allowedSql('t', '$4')} AND NOT ${marketPausedSql('t')}`;
  const args = [zone, w.id, w.executor, pausedKeys(policy(db)), exclude];
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{ run_id: string; spec: Spec }>(
      `SELECT q.run_id,q.spec FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id
       WHERE ${claimable} AND NOT (t.platform=ANY($5::text[]))
       ORDER BY t.priority DESC,q.attempts,q.track_id LIMIT 1 FOR UPDATE OF q,t SKIP LOCKED`,
      args,
    );
    const candidate = rows[0];
    if (!candidate) {
      const held = await tx.query(
        `SELECT FROM tracks t WHERE t.weekly_worker=$2 AND t.weekly_executor=$3
          AND t.enabled AND t.archived_at IS NULL AND ${marketPausedSql('t')}
          AND NOT EXISTS (SELECT FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id
                          WHERE ${claimable} AND t.platform=ANY($5::text[])) LIMIT 1`,
        args,
      );
      return held.rowCount ? { task: null, paused: true } : { task: null };
    }
    await lockMarket(tx, candidate.spec);
    if (await isMarketPaused(tx, candidate.spec)) return { task: null, paused: true };
    const leased = await tx.query(
      `UPDATE weekly_tasks q SET lease_id=gen_random_uuid(), expires_at=${duration(w)}
       WHERE q.week_start=${week} AND q.run_id=$2
       RETURNING q.run_id AS "runId",q.track_id AS "trackId",q.week_start AS "weekStart",
                 q.lease_id AS "leaseId",q.expires_at AS "expiresAt",q.spec`,
      [zone, candidate.run_id],
    );
    const task = leased.rows[0] ?? null;
    if (task && w.executor === 'agent') task.collector = (await getSettings(tx)).collector;
    return { task };
  });
}

async function report(db: Db, zone: string, w: Worker, action: string, body: unknown) {
  const parsed = (action === 'ingest' ? snapshot : action === 'fail' ? failRequestSchema : lease).safeParse(body);
  if (!parsed.success || JSON.stringify(parsed.data).includes('\\u0000')) throw badRequest('无效的周任务数据');
  const data = parsed.data;
  // Keep pre-019 receipts valid for requests omitting the new optional fields.
  const original = body as Record<string, unknown>;
  const canonical = { ...data } as Record<string, unknown>;
  for (const k of ['exhausted', 'permanent']) if (!(k in original)) delete canonical[k];
  const digest = hash(action + JSON.stringify(canonical));
  return withTx(db, async (tx) => {
    const args = [
      zone,
      w.id,
      w.executor,
      data.runId,
      data.trackId,
      data.weekStart,
      data.leaseId,
      pausedKeys(policy(db)),
    ];
    const { rows } = await tx.query<{
      attempts: number;
      max_attempts: number;
      spec: Spec;
      result_hash: string | null;
    }>(
      `SELECT q.attempts,q.max_attempts,q.spec,q.result_hash
 FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id
 WHERE ${current} AND q.run_id=$4 AND q.track_id=$5 AND q.week_start::text=$6 AND q.lease_id=$7 AND ${allowedSql('t', '$8')}
 FOR UPDATE OF q,t`,
      args,
    );
    const task = rows[0];
    if (!task) throw conflict('任务或租约不匹配');
    if (task.result_hash) {
      if (task.result_hash === digest) return { ok: true };
      throw conflict('任务已结束');
    }
    await lockMarket(tx, task.spec);
    if (action !== 'fail' && await isMarketPaused(tx, task.spec)) throw conflict('该市场已暂停，停止采集');
    // Check wall clock after acquiring locks and again at the publication boundary.
    const active = `run_id=$2 AND week_start=${week} AND expires_at>clock_timestamp()`;
    const key = [zone, data.runId];
    if (action === 'heartbeat') {
      const updated = await tx.query(
        `UPDATE weekly_tasks SET expires_at=${duration(w)} WHERE ${active} RETURNING expires_at AS "expiresAt"`,
        key,
      );
      if (!updated.rowCount) throw conflict('租约已过期');
      return updated.rows[0];
    }
    if (!(await tx.query(`SELECT FROM weekly_tasks WHERE ${active}`, key)).rowCount) throw conflict('租约已过期');
    if (action === 'fail') {
      const failure = data as z.infer<typeof failRequestSchema>;
      const reason = failure.reasonCode ?? 'unspecified';
      const attempts = task.attempts + 1;
      const restricted = /(403|challenge|captcha|blocked|forbidden|verification)/.test(reason);
      const limited = /(429|rate_limit)/.test(reason);
      const retrying =
        !failure.permanent &&
        !restricted &&
        (!limited || failure.retryAfterSeconds !== undefined) &&
        attempts < task.max_attempts;
      const delay = Math.max(attempts === 1 ? 1800 : 7200, failure.retryAfterSeconds ?? 0);
      const result = retrying
        ? await tx.query(
            `UPDATE weekly_tasks SET attempts=$3,last_error_code=$4,
        lease_id=NULL,expires_at=NULL,retry_after=clock_timestamp()+$5::int*interval '1 second'
        WHERE ${active}`,
            [...key, attempts, reason, delay],
          )
        : await tx.query(
            `UPDATE weekly_tasks SET attempts=$3,last_error_code=$4,retry_after=NULL,
        result_hash=$5,outcome='failed' WHERE ${active}`,
            [...key, attempts, reason, digest],
          );
      if (!result.rowCount) throw conflict('租约已过期');
      if (restricted || limited) {
        const timed = limited && !restricted && !failure.permanent && failure.retryAfterSeconds !== undefined;
        await pauseMarket(tx, task.spec, reason, timed ? delay : null);
      }
      return { ok: true, retrying, attempts };
    }
    const result = data as Snapshot;
    await publish(tx, zone, task.spec, result);
    const done = await tx.query(
      `UPDATE weekly_tasks SET result_hash=$3,outcome='published',retry_after=NULL,
      actual_count=$4,exhausted=$5 WHERE ${active}`,
      [...key, digest, result.items.length, result.exhausted],
    );
    if (!done.rowCount) throw conflict('租约已过期');
    return { ok: true };
  });
}

export function registerWeekly(app: FastifyInstance, db: Db, config: Config) {
  if (!config.weeklyEnabled) return;
  const workers = configuredWorkers(config);
  registerWorkerRoutes(app, db, config, workers);
}

function configuredWorkers(config: Config) {
  let workers: Worker[];
  try {
    workers = z.array(workerSchema).parse(JSON.parse(config.weeklyWorkers ?? '[]'));
    if (
      new Set(workers.map((w) => w.id)).size !== workers.length ||
      new Set(workers.map((w) => w.sha256)).size !== workers.length
    )
      throw Error();
  } catch {
    throw Error('Invalid WEEKLY_WORKERS');
  }
  return workers;
}

function registerWorkerRoutes(app: FastifyInstance, db: Db, config: Config, workers: Worker[]) {
  for (const executor of ['agent', 'yingdao']) {
    for (const action of ['claim', 'heartbeat', 'ingest', 'fail']) {
      app.post('/api/weekly/' + executor + '/' + action, async (req) => {
        const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!token) throw unauthorized();
        const digest = Buffer.from(hash(token), 'hex');
        const worker = workers.find((w) => timingSafeEqual(digest, Buffer.from(w.sha256, 'hex')));
        if (!worker) throw unauthorized();
        if (worker.executor !== executor) throw forbidden();
        const serialized = JSON.stringify(req.body ?? {});
        if (
          serialized.includes(token) ||
          /Bearer\s+[a-z0-9_-]+|(?:socks5h?|https?):\/\/[^\s/"@]+@/i.test(serialized)
        ) {
          throw badRequest('任务数据含凭据');
        }
        try {
          if (action === 'claim') {
            const checked = claimRequestSchema.safeParse(req.body);
            if (!checked.success) throw badRequest('领取参数无效');
            const request = checked.data;
            return await claim(db, config.timeZone, worker, request.excludePlatforms);
          }
          return await report(db, config.timeZone, worker, action, req.body);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          req.log.error('weekly task transaction failed');
          throw new HttpError(500, 'internal', '周任务事务失败');
        }
      });
    }
  }
}

const assignment = z
  .object({
    platform: platformSchema,
    site: siteSchema.optional(),
    executor: z.enum(['agent', 'yingdao']).nullable(),
    worker: workerSchema.shape.id.nullable(),
    enabled: z.boolean().optional(),
  })
  .strict();

export function registerWeeklyAdmin(app: FastifyInstance, db: Db, config: Config) {
  app.get('/api/weekly/status', async () => withTx(db, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await tx.query(
      `SELECT ${week} AS "weekStart",q.run_id AS "runId",q.track_id AS "trackId",
 t.platform,t.site,q.executor,q.worker,q.attempts,q.retry_after AS "retryAfter",q.actual_count AS "actualCount",
 q.exhausted,q.last_error_code AS "lastErrorCode",q.expires_at AS "expiresAt",
 CASE WHEN q.outcome IS NOT NULL THEN q.outcome WHEN q.retry_after>now() THEN 'retryWait'
 WHEN q.expires_at>now() THEN 'leased'
 WHEN ${marketPausedSql('t')} OR NOT (${allowedSql('t', '$2')}) OR NOT t.enabled OR t.archived_at IS NOT NULL
   OR t.weekly_executor IS DISTINCT FROM q.executor OR t.weekly_worker IS DISTINCT FROM q.worker
   OR q.spec IS DISTINCT FROM ${spec} THEN 'paused' ELSE 'pending' END AS state
 FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id WHERE q.week_start=${week} ORDER BY q.track_id`,
      [config.timeZone, pausedKeys(config)],
    );
    const counts = { pending: 0, leased: 0, retryWait: 0, published: 0, failed: 0, paused: 0 };
    for (const row of rows) counts[row.state as keyof typeof counts]++;
    const weekStart =
      rows[0]?.weekStart ?? (await tx.query(`SELECT ${week} AS day`, [config.timeZone])).rows[0].day;
    return { weekStart, weeklyEnabled: !!config.weeklyEnabled, counts, tasks: rows,
      pausedMarkets: await pausedMarkets(tx), pausedTargets: pausedKeys(config) };
  }));
  app.post('/api/weekly/markets/resume', async (req) => {
    const body = parse(z.object({
      platform: platformSchema, site: siteSchema, pauseId: z.string().uuid(), confirm: z.literal(true),
    }).strict(), req.body);
    return withTx(db, async (tx) => {
      await resumeMarket(tx, body, body.pauseId);
      await logEvent(tx, { kind: 'weekly.resume', actor: req.user!.username,
        message: '人工解除市场访问暂停 ' + body.platform + ':' + body.site });
      return { ok: true };
    });
  });
  app.post('/api/weekly/tasks/:runId/retry', async (req) => {
    const { runId } = parse(z.object({ runId: z.string().uuid() }), req.params);
    const r = await db.query(
      `UPDATE weekly_tasks q SET outcome=NULL,result_hash=NULL,lease_id=NULL,expires_at=NULL,
 retry_after=NULL,attempts=0,last_error_code=NULL
 WHERE week_start=${week} AND run_id=$2 AND (outcome='failed' OR (outcome IS NULL AND retry_after IS NOT NULL))
 AND (outcome='failed' OR expires_at IS NULL OR expires_at<=clock_timestamp()) AND NOT EXISTS(SELECT FROM runs WHERE id=q.run_id)
 AND EXISTS (SELECT FROM tracks t WHERE t.id=q.track_id AND ${allowedSql('t', '$3')} AND NOT ${marketPausedSql('t')})`,
      [config.timeZone, runId, pausedKeys(config)],
    );
    if (!r.rowCount) throw conflict('仅可重置本周未发布的失败或退避任务');
    return { ok: true };
  });
  app.post('/api/weekly/tracks/assign', async (req) => {
    const body = parse(assignment, req.body);
    if ((body.executor === null) !== (body.worker === null)) throw badRequest('执行身份与角色须同时指定或清空');
    if (
      body.worker &&
      !configuredWorkers(config).some((w) => w.id === body.worker && w.executor === body.executor)
    )
      throw badRequest('未配置该执行身份');
    return withTx(db, async (tx) => {
      const tracks = await tx.query(
        `SELECT id FROM tracks WHERE platform=$1 AND ($2::text IS NULL OR site=$2)
 AND archived_at IS NULL ORDER BY id FOR UPDATE`,
        [body.platform, body.site ?? null],
      );
      const ids = tracks.rows.map((t) => t.id);
      const busy = await tx.query(
        `SELECT FROM runs WHERE track_id=ANY($1) AND status='leased'
 UNION ALL SELECT FROM weekly_tasks WHERE track_id=ANY($1) AND outcome IS NULL AND expires_at>clock_timestamp() LIMIT 1`,
        [ids],
      );
      if (busy.rowCount) throw conflict('存在在途任务，不能切换执行身份');
      await tx.query(
        `UPDATE tracks SET weekly_executor=$2,weekly_worker=$3,enabled=coalesce($4,enabled),
 weekly_size=CASE WHEN $2::text IS NULL THEN NULL ELSE weekly_size END,updated_at=now() WHERE id=ANY($1)`,
        [ids, body.executor, body.worker, body.enabled ?? null],
      );
      if (body.executor)
        await tx.query(
          `UPDATE weekly_tasks q SET worker=t.weekly_worker,executor=t.weekly_executor,
 spec=${spec},lease_id=NULL,expires_at=NULL FROM tracks t WHERE q.track_id=t.id AND t.id=ANY($2)
 AND q.week_start=${week} AND q.outcome IS NULL`,
          [config.timeZone, ids],
        );
      return { updated: ids.length };
    });
  });
}
