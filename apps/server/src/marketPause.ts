import type { Queryable, Tx } from './db';
import { conflict } from './http';

type Market = { platform: string; site: string };
const prefix = 'weekly.pause.';
const key = (m: Market) => prefix + m.platform.toLowerCase() + ':' + m.site.trim().toUpperCase();
const active = "coalesce((s.value->>'retryAt')::timestamptz,'infinity'::timestamptz)>clock_timestamp()";

/** Use a separate settings key for each market, independent of the current week, task and worker. */
export function marketPausedSql(alias: string) {
  return `EXISTS (SELECT FROM settings s
    WHERE s.key='${prefix}'||lower(${alias}.platform)||':'||upper(trim(${alias}.site)) AND ${active})`;
}

// Take after the task/track row locks and before checking the current state.
// Even when no settings row exists yet, a concurrent first pause cannot race a publication.
export async function lockMarket(tx: Tx, market: Market) {
  await tx.query('SELECT pg_advisory_xact_lock(7301110,hashtext($1))', [key(market)]);
}

export async function isMarketPaused(db: Queryable, market: Market) {
  const result = await db.query(`SELECT FROM settings s WHERE s.key=$1 AND ${active}`, [key(market)]);
  return !!result.rowCount;
}

export async function pauseMarket(tx: Tx, market: Market, reason: string, seconds: number | null) {
  // Null means a manual hold. Never shorten a running timer or replace a manual hold with a timer.
  await tx.query(
    `INSERT INTO settings AS s (key,value,updated_at)
     VALUES ($1, jsonb_build_object(
       'platform',$2::text, 'site',$3::text, 'pauseId',gen_random_uuid(), 'reasonCode',$4::text,
       'pausedAt',clock_timestamp(), 'retryAt',clock_timestamp()+$5::int*interval '1 second'
     ),clock_timestamp())
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
     WHERE (excluded.value->>'retryAt') IS NULL OR
       (s.value->>'retryAt')::timestamptz < (excluded.value->>'retryAt')::timestamptz`,
    [key(market), market.platform, market.site, reason, seconds],
  );
}

export const heldMarketsSql = `SELECT s.value->>'platform' AS platform, s.value->>'site' AS site
  FROM settings s WHERE s.key LIKE '${prefix}%' AND ${active}`;

export async function pausedMarkets(db: Queryable) {
  const { rows } = await db.query(
    `SELECT s.value->>'platform' AS platform, s.value->>'site' AS site,
            s.value->>'pauseId' AS "pauseId", s.value->>'reasonCode' AS "reasonCode",
            s.value->>'pausedAt' AS "pausedAt", s.value->>'retryAt' AS "retryAt"
       FROM settings s WHERE s.key LIKE '${prefix}%' AND ${active} ORDER BY s.key`,
  );
  return rows;
}

export async function resumeMarket(tx: Tx, market: Market, pauseId: string) {
  await lockMarket(tx, market);
  const result = await tx.query(
    `DELETE FROM settings s WHERE s.key=$1 AND s.value->>'pauseId'=$2 AND s.value->>'retryAt' IS NULL
       AND NOT EXISTS (SELECT FROM runs WHERE status='leased' AND platform=$3 AND site=$4)
       AND NOT EXISTS (
         SELECT FROM weekly_tasks q WHERE q.outcome IS NULL AND q.expires_at>clock_timestamp()
           AND q.spec->>'platform'=$3 AND q.spec->>'site'=$4
       )`,
    [key(market), pauseId, market.platform, market.site],
  );
  if (!result.rowCount) throw conflict('暂停状态已变更、仍有在途租约或限流等待尚未结束');
}
