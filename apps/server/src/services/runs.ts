import type {
  FinishRequest,
  FinishResponse,
  Platform,
  ScrapeRunIngestRequest,
  ScrapeRunIngestResponse,
} from '@radar/contracts';
import { scrapeRunIngestSchema } from '@radar/contracts';
import { decideRunStatus, nextDueAt } from '@radar/domain';
import type { Db, Queryable, Tx } from '../db';
import { withTx } from '../db';
import { badRequest, notFound } from '../http';
import { ingestBatch } from './ingest';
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
): Promise<void> {
  await tx.query(
    `UPDATE runs SET status = $2, end_reason = $3, message = $4, finished_at = now(),
       pages = GREATEST(pages, COALESCE($5, pages))
     WHERE id = $1`,
    [run.id, outcome.status, outcome.reason, outcome.message, outcome.pages ?? null],
  );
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

export async function finishRun(
  db: Db,
  runId: string,
  body: FinishRequest,
  timeZone: string,
): Promise<FinishResponse | null> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      track_id: number | null;
      status: string;
      target_count: number;
      accepted_count: number;
      cancel_requested: boolean;
      platform: string;
      track_kind: 'list' | 'shop' | null;
    }>(
      `SELECT r.*, t.kind AS track_kind
       FROM runs r LEFT JOIN tracks t ON t.id = r.track_id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [runId],
    );
    const run = rows[0];
    if (!run) return null;
    if (run.status !== 'leased') return { status: run.status as FinishResponse['status'], accepted: run.accepted_count };

    const status = run.cancel_requested
      ? 'cancelled'
      : decideRunStatus({
          reason: body.reason,
          accepted: run.accepted_count,
          targetCount: run.target_count,
          trackKind: run.track_kind ?? 'list',
        });
    await finalize(tx, run, { status, reason: body.reason, message: body.message, pages: body.pages }, timeZone);
    if (status === 'blocked' || status === 'failed') {
      await logEvent(tx, {
        level: 'warn',
        kind: `run.${status}`,
        actor: 'scraper',
        message: `${run.platform} 任务${status === 'blocked' ? '遇到风控' : '失败'}：${body.message ?? body.reason}`,
        detail: { runId, trackId: run.track_id, accepted: run.accepted_count },
      });
    }
    return { status, accepted: run.accepted_count };
  });
}

/**
 * 采集完成一次性事务写库核心入口（内置 Patchright / 商业 API / 远程 Worker 共用）：
 * 汇率折算 → products & observations 写入 → 榜单自然排名计算 → 触发销量与翻译队列。
 */
export async function completeScrapeRun(
  db: Db,
  rawInput: ScrapeRunIngestRequest,
  timeZone: string,
): Promise<ScrapeRunIngestResponse> {
  const input = scrapeRunIngestSchema.parse(rawInput);
  const rates = await loadRates(db);

  let runId = input.runId ?? null;
  let platform: Platform | null = input.platform ?? null;
  let site: string | null = input.site ? input.site.trim().toUpperCase() : null;
  let pageUrl = input.pageUrl ?? null;

  if (runId) {
    const r = await db.query<{ id: string; track_id: number | null; platform: Platform; site: string; status: string; track_url?: string }>(
      `SELECT r.id, r.track_id, r.platform, r.site, r.status, t.url AS track_url
       FROM runs r LEFT JOIN tracks t ON t.id = r.track_id WHERE r.id = $1`,
      [runId],
    );
    const row = r.rows[0];
    if (!row) throw notFound('指定的 runId 不存在');
    platform = platform ?? row.platform;
    site = site ?? String(row.site).trim();
    pageUrl = pageUrl ?? row.track_url ?? `https://${platform}.com/`;
  } else if (input.trackId) {
    const tr = await db.query<{
      id: number;
      platform: Platform;
      site: string;
      url: string;
      target_count: number;
      proxy_label: string | null;
    }>('SELECT id, platform, site, url, target_count, proxy_label FROM tracks WHERE id = $1 AND weekly_executor IS NULL', [input.trackId]);
    const track = tr.rows[0];
    if (!track) throw notFound('指定的 trackId 不存在');
    platform = platform ?? track.platform;
    site = site ?? String(track.site).trim();
    pageUrl = pageUrl ?? track.url;

    const created = await db.query<{ id: string }>(
      `INSERT INTO runs (
         track_id, platform, site, status, target_count, allocation_mode,
         bit_profile_name, exit_ip, lease_expires_at
       )
       VALUES ($1, $2, $3, 'leased', $4, NULL, $5, $6, now() + interval '10 minutes')
       RETURNING id`,
      [
        track.id,
        platform,
        site,
        track.target_count,
        input.profileLabel ?? null,
        input.exitIp ?? track.proxy_label ?? null,
      ],
    );
    runId = created.rows[0]!.id;
  }

  if (!platform || !site) {
    throw badRequest('未传 runId 或 trackId 时，请至少提供 platform 与 site');
  }
  if (!pageUrl) {
    pageUrl = `https://www.${platform}.com/`;
  }

  let accepted = 0;
  let rejected = 0;

  if (input.items.length > 0) {
    const ing = await ingestBatch(
      db,
      {
        runId,
        platform,
        site,
        source: input.source,
        pageUrl,
        capturedAt: new Date().toISOString(),
        items: input.items,
      },
      {
        nodeId: 0,
        rates,
        timeZone,
        passiveEnabled: true,
      },
    );
    accepted = ing.accepted;
    rejected = ing.rejected;
  }

  if (!runId) {
    return {
      ok: true,
      runId: null,
      status: 'succeeded',
      accepted,
      rejected,
    };
  }

  const fin = await finishRun(
    db,
    runId,
    {
      reason: input.reason,
      pages: input.pages,
      message: input.message ?? null,
    },
    timeZone,
  );

  return {
    ok: true,
    runId,
    status: fin?.status ?? 'succeeded',
    accepted: fin?.accepted ?? accepted,
    rejected,
  };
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
      await finalize(tx, run, { status: run.cancel_requested ? 'cancelled' : 'expired', reason: null, message: '采集超时，任务已自动回收' }, timeZone);
    }
    return rows.length;
  });
}

export async function cancelRun(db: Db, runId: string): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE runs SET cancel_requested = TRUE WHERE id = $1 AND status = 'leased'`, [runId]);
  return (rowCount ?? 0) > 0;
}
