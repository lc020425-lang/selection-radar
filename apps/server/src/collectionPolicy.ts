import { allowedSql, policy, isTargetPaused, legacyWorkerDisabled } from './config';
import type { Platform } from '@radar/contracts';
import type { Db, Tx } from './db';
import { conflict } from './http';
import { isMarketPaused, lockMarket, marketPausedSql } from './marketPause';

export function legacyAllowedSql(alias: string, param: string) {
  return `${allowedSql(alias, param)} AND NOT ${marketPausedSql(alias)}`;
}

export async function ensureRunnable(db: Db, id: number) {
  const { rows } = await db.query('SELECT platform,site,weekly_executor FROM tracks WHERE id=$1', [id]);
  const track = rows[0];
  if (!track) return;
  await ensureActiveMarket(db, track.platform, track.site);
  const config = policy(db);
  if (config.disableLocalScraper && legacyWorkerDisabled(config)) throw conflict('中枢已停用旧采集入口');
  if (track.weekly_executor) throw conflict('已分配周任务的轨道不能使用旧采集入口');
}
export function ensureLegacyWorker(db: Db) {
  if (legacyWorkerDisabled(policy(db))) throw conflict('旧远程采集入口已禁用');
}

export function ensureLocal(db: Db) {
  if (policy(db).disableLocalScraper) throw conflict('本机采集已禁用');
}

export async function ensureActiveMarket(db: Db, platform: string, site: string, tx?: Tx) {
  if (isTargetPaused(policy(db), platform, site))
    throw conflict('该平台站点已暂停采集，历史数据保留中');
  if (tx) await lockMarket(tx, { platform, site });
  if (await isMarketPaused(tx ?? db, { platform, site })) throw conflict('该市场已暂停，停止采集');
}

export interface LegacyRun {
  id: string;
  track_id: number;
  platform: Platform;
  site: string;
  url: string;
  track_kind: 'list' | 'shop';
  target_count: number;
  accepted_count: number;
  cancel_requested: boolean;
}

/** A legacy report must still own a live run on the original, unassigned track.
 * Keep the locks through ingest, heartbeat/finish and commit. Never downgrade a late report to passive data. */
export async function lockLegacyRun(
  db: Db, tx: Tx, runId: string,
  expected?: { trackId?: number | null; platform?: string; site?: string },
): Promise<LegacyRun> {
  const { rows } = await tx.query<LegacyRun>(
    `SELECT r.id,r.track_id,r.platform,r.site,r.target_count,r.accepted_count,r.cancel_requested,
            t.url,t.kind AS track_kind
       FROM runs r JOIN tracks t ON t.id=r.track_id
      WHERE r.id=$1 AND r.status='leased' AND r.lease_expires_at>clock_timestamp()
        AND t.archived_at IS NULL AND t.weekly_executor IS NULL
        AND t.platform=r.platform AND t.site=r.site
        AND NOT EXISTS (SELECT FROM weekly_tasks q WHERE q.run_id=r.id)
      FOR UPDATE OF r,t`, [runId],
  );
  const run = rows[0];
  if (!run ||
      (expected?.trackId != null && expected.trackId !== run.track_id) ||
      (expected?.platform && expected.platform !== run.platform) ||
      (expected?.site && expected.site.trim().toUpperCase() !== run.site.trim().toUpperCase()))
    throw conflict('任务已结束、租约已失效或轨道不匹配');
  await ensureActiveMarket(db, run.platform, run.site, tx);
  return run;
}
