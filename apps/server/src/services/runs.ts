import type {
  FinishRequest,
  FinishResponse,
  ScrapeRunIngestRequest,
  ScrapeRunIngestResponse,
} from '@radar/contracts';
import { scrapeRunIngestSchema } from '@radar/contracts';
import { decideRunStatus, nextDueAt } from '@radar/domain';
import type { Db, Queryable, Tx } from '../db';
import { withTx } from '../db';
import { badRequest, conflict, notFound } from '../http';
import { ensureActiveMarket, lockLegacyRun, type LegacyRun } from '../collectionPolicy';
import { ingestInTransaction } from './ingest';
import { loadRates, logEvent } from './settings';

/** 运行结束后更新任务的下次时间和连续失败次数。 */
async function releaseTrack(tx: Queryable, trackId: number, status: string): Promise<void> {
  const { rows } = await tx.query<{ interval_hours: number; fail_streak: number }>(
    'SELECT interval_hours, fail_streak FROM tracks WHERE id = $1',
    [trackId],
  );
  const t = rows[0];
  if (!t) return;
  const ok = status === 'succeeded';
  const failStreak = ok || status === 'cancelled' ? 0 : t.fail_streak + 1;
  const effective = status === 'expired' && failStreak >= 3 ? 'failed' : status;
  const now = new Date();
  const due = nextDueAt({
    status: effective as Parameters<typeof nextDueAt>[0]['status'],
    now,
    intervalHours: t.interval_hours,
    failStreak,
  });
  await tx.query(
    `UPDATE tracks SET next_due_at = now() + $2 * interval '1 millisecond', fail_streak = $3, updated_at = now() WHERE id = $1`,
    [trackId, Math.max(0, due.getTime() - now.getTime()), failStreak],
  );
}

/**
 * 按「页码 → 页内位置」给本次运行的商品排名（同一商品取最靠前的位置），并算出剔除广告后的自然排名。
 */
export async function computeRunRanks(tx: Tx, runId: string, timeZone: string): Promise<number> {
  const { rowCount } = await tx.query(
    `WITH firsts AS (
       SELECT DISTINCT ON (o.product_id) o.product_id, o.page, o.idx, o.sponsored
       FROM observations o
       WHERE o.run_id = $1 AND o.page IS NOT NULL
       ORDER BY o.product_id, o.page, o.idx, o.observed_at
     ), ordered AS (
       SELECT product_id, sponsored,
              row_number() OVER (ORDER BY page, idx, product_id) AS rank
       FROM firsts
     ), nat AS (
       SELECT product_id, row_number() OVER (ORDER BY rank) AS natural_rank
       FROM ordered WHERE NOT sponsored
     )
     INSERT INTO run_ranks (run_id, track_id, rank_date, product_id, rank, natural_rank, sponsored)
     SELECT $1, r.track_id, (r.leased_at AT TIME ZONE $2)::date, o.product_id, o.rank, n.natural_rank, o.sponsored
     FROM ordered o
     JOIN runs r ON r.id = $1
     LEFT JOIN nat n ON n.product_id = o.product_id
     WHERE r.track_id IS NOT NULL
     ON CONFLICT (run_id, product_id) DO NOTHING`,
    [runId, timeZone],
  );
  return rowCount ?? 0;
}

async function finalize(
  tx: Tx,
  run: { id: string; track_id: number | null; target_count: number; accepted_count: number; cancel_requested: boolean },
  outcome: { status: string; reason: string | null; message: string | null; pages?: number },
  timeZone: string,
  reaping = false,
): Promise<void> {
  const updated = await tx.query(
    `UPDATE runs SET status = $2, end_reason = $3, message = $4, finished_at = now(),
       pages = GREATEST(pages, COALESCE($5, pages))
     WHERE id = $1 AND status = 'leased' AND ($6::boolean OR lease_expires_at > clock_timestamp())`,
    [run.id, outcome.status, outcome.reason, outcome.message, outcome.pages ?? null, reaping],
  );
  if (!updated.rowCount) throw conflict('任务已结束或租约过期');
  if (run.accepted_count > 0) await computeRunRanks(tx, run.id, timeZone);
  if (run.track_id) {
    await releaseTrack(tx, run.track_id, outcome.status);
    await tx.query(
      `INSERT INTO metric_queue (product_id)
       SELECT DISTINCT product_id FROM run_ranks
       WHERE track_id = $1 AND rank_date >= (now() AT TIME ZONE $2)::date - 8
       ON CONFLICT DO NOTHING`,
      [run.track_id, timeZone],
    );
  }
}

async function finishLocked(tx: Tx, run: LegacyRun, body: FinishRequest, timeZone: string): Promise<FinishResponse> {
  const status = run.cancel_requested
    ? 'cancelled'
    : decideRunStatus({
        reason: body.reason,
        accepted: run.accepted_count,
        targetCount: run.target_count,
        trackKind: run.track_kind,
      });
  await finalize(tx, run, { status, reason: body.reason, message: body.message, pages: body.pages }, timeZone);
  if (status === 'blocked' || status === 'failed') {
    await logEvent(tx, {
      level: 'warn',
      kind: `run.${status}`,
      actor: 'scraper',
      message: `${run.platform} 任务${status === 'blocked' ? '遇到风控' : '失败'}：${body.message ?? body.reason}`,
      detail: { runId: run.id, trackId: run.track_id, accepted: run.accepted_count },
    });
  }
  return { status, accepted: run.accepted_count };
}

export async function finishRun(db: Db, runId: string, body: FinishRequest, timeZone: string) {
  return withTx(db, async (tx) => finishLocked(tx, await lockLegacyRun(db, tx, runId), body, timeZone));
}

/** Legacy finish is a single transaction. Passive imports are explicit, with neither runId nor trackId. */
export async function completeScrapeRun(
  db: Db, rawInput: ScrapeRunIngestRequest, timeZone: string,
): Promise<ScrapeRunIngestResponse> {
  const input = scrapeRunIngestSchema.parse(rawInput);
  return withTx(db, async (tx) => {
    let runId = input.runId ?? null;
    if (!runId && input.trackId) {
      const created = await tx.query<{ id: string }>(
        `INSERT INTO runs (track_id, platform, site, status, target_count, bit_profile_name, exit_ip, lease_expires_at)
         SELECT id,platform,site,'leased',target_count,$2,coalesce($3,proxy_label),now()+interval '10 minutes'
           FROM tracks WHERE id=$1 AND weekly_executor IS NULL AND archived_at IS NULL
          FOR UPDATE RETURNING id`,
        [input.trackId, input.profileLabel ?? null, input.exitIp ?? null],
      );
      if (!created.rows[0]) throw notFound('指定的 trackId 不存在或已分配周任务');
      runId = created.rows[0].id;
    }
    const run = runId ? await lockLegacyRun(db, tx, runId, input) : null;
    const platform = run?.platform ?? input.platform;
    const site = (run?.site ?? input.site)?.trim().toUpperCase();
    if (!platform || !site) throw badRequest('未传 runId 或 trackId 时，请至少提供 platform 与 site');
    if (!run) await ensureActiveMarket(db, platform, site, tx);

    let accepted = 0;
    let rejected = 0;
    if (input.items.length && !run?.cancel_requested) {
      const result = await ingestInTransaction(tx, {
        runId, platform, site, source: input.source, items: input.items,
        pageUrl: input.pageUrl ?? run?.url ?? `https://www.${platform}.com/`,
        capturedAt: new Date().toISOString(),
      }, { nodeId: 0, rates: await loadRates(tx), timeZone, passiveEnabled: !run });
      accepted = result.accepted;
      rejected = result.rejected;
      if (run) run.accepted_count = result.runAccepted ?? run.accepted_count;
    }
    if (!run) return { ok: true, runId: null, status: 'succeeded', accepted, rejected };
    if (input.runId && !run.cancel_requested && (input.profileLabel || input.exitIp)) {
      await tx.query(
        'UPDATE runs SET bit_profile_name=coalesce($2,bit_profile_name), exit_ip=coalesce($3,exit_ip) WHERE id=$1',
        [run.id, input.profileLabel ?? null, input.exitIp ?? null],
      );
    }
    const fin = await finishLocked(tx, run,
      { reason: input.reason, pages: input.pages, message: input.message ?? null }, timeZone);
    return { ok: true, runId, status: fin.status, accepted: fin.accepted, rejected };
  });
}

/** 回收超时的运行，释放锁定的任务。 */
export async function reapExpiredRuns(db: Db, timeZone: string): Promise<number> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      track_id: number | null;
      target_count: number;
      accepted_count: number;
      cancel_requested: boolean;
    }>(
      `SELECT id, track_id, target_count, accepted_count, cancel_requested FROM runs
       WHERE status = 'leased' AND lease_expires_at < now()
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
    );
    for (const run of rows) {
      await finalize(tx, run, { status: run.cancel_requested ? 'cancelled' : 'expired', reason: null, message: '采集超时，任务已自动回收' }, timeZone, true);
    }
    return rows.length;
  });
}

export async function cancelRun(db: Db, runId: string): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE runs SET cancel_requested = TRUE WHERE id = $1 AND status = 'leased'`, [runId]);
  return (rowCount ?? 0) > 0;
}
