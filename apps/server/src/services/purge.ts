import { allowedSql, pausedKeys, type Config } from '../config';
import { withTx, type Db } from '../db';
import { heldMarketsSql } from '../marketPause';

export function purgeCollection(db: Db, config: Config, includePaused: boolean) {
  return withTx(db, async (tx) => {
    // Prevent claims, inserts and publications from racing the retained-set calculation.
    await tx.query('LOCK TABLE weekly_tasks,tracks,runs,products IN SHARE ROW EXCLUSIVE MODE');
    const paused = includePaused ? [] : pausedKeys(config);
    // Protect the whole market for active runs, including products not yet observed by the lease.
    await tx.query(`CREATE TEMP TABLE protected_markets ON COMMIT DROP AS
 SELECT platform,site FROM runs WHERE status='leased'
 UNION SELECT t.platform,t.site FROM tracks t JOIN weekly_tasks q ON q.track_id=t.id
 WHERE q.outcome IS NULL AND q.expires_at>clock_timestamp()
 UNION SELECT q.spec->>'platform',q.spec->>'site' FROM weekly_tasks q
 WHERE q.outcome IS NULL AND q.expires_at>clock_timestamp()
 UNION ${heldMarketsSql}`);
    const removable = (a: string) => `${allowedSql(a, '$1')} AND NOT EXISTS
 (SELECT FROM protected_markets m WHERE m.platform=${a}.platform AND m.site=${a}.site)`;
    await tx.query(
      `DELETE FROM weekly_tasks q USING tracks t WHERE t.id=q.track_id AND ${removable('t')}
 AND EXISTS (SELECT FROM jsonb_to_record(q.spec) AS original(platform text,site text) WHERE ${removable('original')})
 AND (q.outcome IS NOT NULL OR q.expires_at IS NULL OR q.expires_at<=clock_timestamp())`,
      [paused],
    );
    for (const table of ['observations', 'run_ranks', 'product_daily']) {
      await tx.query(`DELETE FROM ${table} d USING products p WHERE d.product_id=p.id AND ${removable('p')}`, [
        paused,
      ]);
    }
    const { rowCount } = await tx.query(
      `DELETE FROM products p WHERE ${removable('p')} AND p.category_manual IS NULL AND NOT EXISTS (
 SELECT FROM product_notes n WHERE n.product_id=p.id AND (n.watch IS NOT NULL OR n.note IS NOT NULL
 OR cardinality(n.tags)>0 OR n.supply_cost_cny IS NOT NULL))`,
      [paused],
    );
    await tx.query(
      `DELETE FROM runs r WHERE r.status<>'leased' AND ${removable('r')}
 AND NOT EXISTS(SELECT FROM run_ranks rr WHERE rr.run_id=r.id)
 AND NOT EXISTS(SELECT FROM observations o WHERE o.run_id=r.id)`,
      [paused],
    );
    if (!paused.length && !(await tx.query('SELECT FROM protected_markets LIMIT 1')).rowCount) {
      await tx.query('DELETE FROM product_clusters');
      await tx.query('DELETE FROM web_intel_snapshots WHERE product_id IS NULL');
      await tx.query('DELETE FROM ai_reports');
    }
    await tx.query(`UPDATE tracks t SET next_due_at=now(),fail_streak=0 WHERE ${removable('t')}`, [paused]);
    await tx.query(
      `INSERT INTO metric_queue(product_id) SELECT p.id FROM products p WHERE ${removable('p')} ON CONFLICT DO NOTHING`,
      [paused],
    );
    return rowCount ?? 0;
  });
}
