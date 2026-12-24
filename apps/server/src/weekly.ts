import { createHash, timingSafeEqual } from 'node:crypto';
import { observationSchema, observationSourceSchema, platformSchema, siteSchema } from '@radar/contracts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from './config';
import { withTx, type Db, type Tx } from './db';
import { badRequest, conflict, forbidden, unauthorized, HttpError } from './http';
import { ingestInTransaction } from './services/ingest';
import { computeRunRanks } from './services/runs';
import { loadRates } from './services/settings';

const week = "date_trunc('week',clock_timestamp() AT TIME ZONE $1)::date";
const spec = `jsonb_build_object('platform', t.platform, 'site', t.site, 'url', t.url,
  'targetCount', t.target_count, 'expected', coalesce(t.weekly_size,t.target_count),
  'maxPages', t.max_pages, 'kind', t.kind, 'shopKey', t.shop_key)`;
const eligible = `t.enabled AND t.archived_at IS NULL AND t.weekly_executor IS NOT NULL
  AND NOT EXISTS (SELECT FROM runs r WHERE r.track_id=t.id AND r.status='leased')`;

export async function planWeek(db: Db, timeZone: string) {
  await db.query(
    `INSERT INTO weekly_tasks (week_start,track_id,executor,worker,spec)
 SELECT ${week},t.id,t.weekly_executor,t.weekly_worker,${spec} FROM tracks t
 WHERE ${eligible} ORDER BY t.id ON CONFLICT (week_start,track_id) DO NOTHING`,
    [timeZone],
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
const lease = z
  .object({
    runId: z.string().uuid(),
    trackId: z.number().int().positive().safe(),
    weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    leaseId: z.string().uuid(),
  })
  .strict();
const link = z
  .string()
  .url()
  .max(2000)
  .refine((s) => {
    const u = URL.parse(s);
    return !!u && ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password;
  });
const shape = observationSchema.shape;
const money = shape.price
  .unwrap()
  .extend({ amount: z.number().nonnegative().max(999999999999) })
  .strict()
  .nullable();
const count = z.number().int().nonnegative().max(2147483647);
const item = observationSchema
  .extend({
    externalId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(1000),
    depth: z.literal('list'),
    position: shape.position.unwrap().strict(),
    url: link.nullable(),
    image: link.nullable(),
    price: money,
    listPrice: money,
    reviews: count.nullable(),
    stock: count.nullable(),
    sold: shape.sold.unwrap().extend({ value: count }).strict().nullable(),
    recentSold: shape.recentSold.unwrap().extend({ value: count }).strict().nullable(),
    shop: shape.shop.unwrap().strict().nullable(),
    ext: z.object({ international: z.boolean().optional() }).strict(),
  })
  .strict();
const snapshot = lease.extend({
  platform: platformSchema,
  site: siteSchema,
  pageUrl: link,
  source: observationSourceSchema,
  complete: z.literal(true),
  items: z.array(item).min(1).max(1000),
});
type Snapshot = z.infer<typeof snapshot>;
interface Spec {
  platform: string;
  site: string;
  url: string;
  targetCount: number;
  expected: number;
  maxPages: number;
  kind: string;
  shopKey: string | null;
}

async function publish(tx: Tx, zone: string, s: Spec, data: Snapshot) {
  const { runId, trackId, platform, site, pageUrl, source, items } = data;
  const unique = new Set(items.map((o) => o.externalId));
  const pages = new Set(items.map((o) => o.position.page));
  const positions = new Set(items.map((o) => o.position.page + ':' + o.position.index));
  if (
    platform !== s.platform ||
    site !== s.site ||
    pageUrl !== s.url ||
    items.length !== s.expected ||
    unique.size !== items.length ||
    pages.size !== Math.max(...pages) ||
    positions.size !== items.length ||
    items.some((o) => o.position.page > s.maxPages || (s.kind === 'shop' && s.shopKey && o.shop?.id !== s.shopKey))
  )
    throw badRequest('快照与轨道或预定榜单不匹配');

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
  if (result.runAccepted !== s.expected || (await computeRunRanks(tx, runId, zone)) !== s.expected)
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
const duration = "clock_timestamp()+interval '5 minutes'";

async function claim(db: Db, zone: string, w: Worker) {
  const { rows } = await db.query(
    `WITH candidate AS (
 SELECT q.run_id FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id
 WHERE ${current} AND q.outcome IS NULL AND (q.expires_at IS NULL OR q.expires_at<=clock_timestamp())
 ORDER BY t.priority DESC,q.track_id LIMIT 1 FOR UPDATE OF q,t SKIP LOCKED)
 UPDATE weekly_tasks q SET lease_id=gen_random_uuid(),expires_at=${duration}
 FROM candidate c WHERE q.run_id=c.run_id
 RETURNING q.run_id AS "runId",q.track_id AS "trackId",q.week_start AS "weekStart",
 q.lease_id AS "leaseId", q.expires_at AS "expiresAt", q.spec`,
    [zone, w.id, w.executor],
  );
  return { task: rows[0] ?? null };
}

async function report(db: Db, zone: string, w: Worker, action: string, body: unknown) {
  const parsed = (action === 'ingest' ? snapshot : lease).safeParse(body);
  if (!parsed.success || JSON.stringify(parsed.data).includes('\\u0000')) throw badRequest('无效的周任务数据');
  const data = parsed.data;
  const digest = hash(action + JSON.stringify(data));
  return withTx(db, async (tx) => {
    const args = [zone, w.id, w.executor, data.runId, data.trackId, data.weekStart, data.leaseId];
    const { rows } = await tx.query<{ spec: Spec; result_hash: string | null }>(
      `SELECT q.spec,q.result_hash
 FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id
 WHERE ${current} AND q.run_id=$4 AND q.track_id=$5 AND q.week_start::text=$6 AND q.lease_id=$7
 FOR UPDATE OF q,t`,
      args,
    );
    const task = rows[0];
    if (!task) throw conflict('任务或租约不匹配');
    if (task.result_hash) {
      if (task.result_hash === digest) return { ok: true };
      throw conflict('任务已结束');
    }
    // Check wall clock after acquiring locks and again at the publication boundary.
    const active = `run_id=$2 AND week_start=${week} AND expires_at>clock_timestamp()`;
    const key = [zone, data.runId];
    if (action === 'heartbeat') {
      const updated = await tx.query(
        `UPDATE weekly_tasks SET expires_at=${duration} WHERE ${active} RETURNING expires_at AS "expiresAt"`,
        key,
      );
      if (!updated.rowCount) throw conflict('租约已过期');
      return updated.rows[0];
    }
    if (!(await tx.query(`SELECT FROM weekly_tasks WHERE ${active}`, key)).rowCount) throw conflict('租约已过期');
    if (action === 'ingest') await publish(tx, zone, task.spec, data as Snapshot);
    const done = await tx.query(`UPDATE weekly_tasks SET result_hash=$3,outcome=$4 WHERE ${active}`, [
      ...key,
      digest,
      action === 'fail' ? 'failed' : 'published',
    ]);
    if (!done.rowCount) throw conflict('租约已过期');
    return { ok: true };
  });
}

export function registerWeekly(app: FastifyInstance, db: Db, config: Config) {
  if (!config.weeklyEnabled) return;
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
  for (const executor of ['agent', 'yingdao']) {
    for (const action of ['claim', 'heartbeat', 'ingest', 'fail']) {
      app.post('/api/weekly/' + executor + '/' + action, async (req) => {
        const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!token) throw unauthorized();
        const digest = Buffer.from(hash(token), 'hex');
        const worker = workers.find((w) => timingSafeEqual(digest, Buffer.from(w.sha256, 'hex')));
        if (!worker) throw unauthorized();
        if (worker.executor !== executor) throw forbidden();
        try {
          if (action === 'claim') {
            if (!z.object({}).strict().safeParse(req.body).success) throw badRequest('领取请求须为空对象');
            return await claim(db, config.timeZone, worker);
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
