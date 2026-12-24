import { policy, isTargetPaused } from './config';
import type { Db } from './db';
import { conflict } from './http';

export async function ensureRunnable(db: Db, id: number) {
  const { rows } = await db.query('SELECT platform,site,weekly_executor FROM tracks WHERE id=$1', [id]);
  const track = rows[0];
  if (!track) return;
  if (isTargetPaused(policy(db), track.platform, track.site))
    throw conflict('该平台站点已暂停采集，历史数据保留中');
  if (track.weekly_executor) throw conflict('已分配周任务的轨道不能使用旧采集入口');
}
export function ensureLocal(db: Db) {
  if (policy(db).disableLocalScraper) throw conflict('本机采集已禁用');
}
