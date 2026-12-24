-- Selection Radar. PostgreSQL 16 psql. Read-only and aggregate-only.
-- Designed for schema versions 017, 018, 019. Run only in an approved window.
-- Pass -v biz_tz=Asia/Shanghai or the approved TIMEZONE. No credentials or leases are printed.
\set ON_ERROR_STOP on
\pset pager off
\if :{?biz_tz}
\else
\set biz_tz 'Asia/Shanghai'
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '25s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = public, pg_catalog;
SELECT current_setting('transaction_read_only') AS read_only,
       now() AT TIME ZONE :'biz_tz' AS observed_local,
       count(*) AS migration_count, max(name) AS last_migration
FROM schema_migrations;
SELECT to_regclass('public.weekly_tasks') IS NOT NULL AS has_weekly,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='weekly_tasks' AND column_name='retry_after') AS has_retry
\gset
SELECT count(*) FILTER(WHERE status='leased') AS all_legacy_leased,
       count(*) FILTER(WHERE status='leased' AND lease_expires_at<=now()) AS legacy_expired_not_reaped,
       count(*) FILTER(WHERE status='leased' AND cancel_requested) AS cancel_requested_not_closed
  FROM runs;
SELECT COALESCE((SELECT value->>'engine' FROM settings WHERE key='scraper'),'patchright') AS configured_legacy_engine,
       COALESCE((SELECT value->>'autoSchedule' FROM settings WHERE key='scraper'),'false') AS configured_auto_schedule,
       COALESCE((SELECT value->>'workerBridgeEnabled' FROM settings WHERE key='scraper'),'check_runtime') AS configured_bridge;
\if :has_weekly
SELECT count(*) FILTER(WHERE outcome IS NULL AND expires_at>now()) AS weekly_live_all_weeks,
       count(*) FILTER(WHERE outcome IS NULL AND expires_at<=now()) AS expired_not_terminal,
       count(*) FILTER(WHERE outcome IS NULL AND week_start<date_trunc('week',now() AT TIME ZONE :'biz_tz')::date) AS prior_unfinished,
       count(*) FILTER(WHERE outcome IS NULL AND week_start=date_trunc('week',now() AT TIME ZONE :'biz_tz')::date) AS current_unfinished,
       count(*) FILTER(WHERE outcome IS NOT NULL AND expires_at>now()) AS completed_with_receipts
FROM weekly_tasks;
SELECT platform,trim(site) AS site,enabled,weekly_executor,count(*) AS tracks,
       count(*) FILTER(WHERE weekly_size IS NOT NULL) AS with_custom_size
FROM tracks WHERE archived_at IS NULL GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;
SELECT count(*) AS stale_assignment_or_disabled
FROM weekly_tasks q JOIN tracks t ON t.id=q.track_id WHERE q.outcome IS NULL AND q.week_start=date_trunc('week',now() AT TIME ZONE :'biz_tz')::date
AND (t.weekly_executor IS DISTINCT FROM q.executor OR t.weekly_worker IS DISTINCT FROM q.worker
 OR NOT t.enabled OR t.archived_at IS NOT NULL OR t.url IS DISTINCT FROM q.spec->>'url'
 OR coalesce(t.weekly_size,t.target_count)::text IS DISTINCT FROM q.spec->>'expected'
 OR t.platform IS DISTINCT FROM q.spec->>'platform' OR trim(t.site) IS DISTINCT FROM q.spec->>'site'
 OR t.target_count::text IS DISTINCT FROM q.spec->>'targetCount'
 OR t.max_pages::text IS DISTINCT FROM q.spec->>'maxPages'
 OR t.kind IS DISTINCT FROM q.spec->>'kind' OR t.shop_key IS DISTINCT FROM q.spec->>'shopKey');
\else
SELECT '017 or earlier, no weekly_tasks table' AS weekly_schema;
\endif
\if :has_retry
SELECT value->>'platform' AS platform,value->>'site' AS site,value->>'reasonCode' AS reason,
       value->>'retryAt' AS retry_at
FROM settings WHERE key LIKE 'weekly.pause.%'
 AND coalesce((value->>'retryAt')::timestamptz,'infinity'::timestamptz)>now() ORDER BY 1,2;
SELECT count(*) FILTER(WHERE q.outcome IS NULL AND q.retry_after>now()) AS in_backoff,
       count(*) FILTER(WHERE q.outcome='published' AND q.actual_count IS NULL) AS historical_actual_unknown,
       count(*) FILTER(WHERE q.outcome='published' AND (r.id IS NULL OR r.status<>'succeeded'
         OR (q.actual_count IS NOT NULL AND q.actual_count<>r.accepted_count))) AS bad_published
FROM weekly_tasks q LEFT JOIN runs r ON r.id=q.run_id;
\endif
WITH goals(platform,markets,goal) AS (
 VALUES ('amazon',ARRAY['US'],34),('mercadolibre',ARRAY['MX','BR'],40),('ebay',ARRAY['US'],12),
        ('temu',ARRAY['US'],27),('walmart',ARRAY['US'],33)
)
SELECT g.platform,g.markets,g.goal AS requested_total,count(t.id) AS unarchived_total,
       count(t.id) FILTER(WHERE t.enabled) AS enabled,
       count(t.id) FILTER(WHERE NOT t.enabled) AS disabled,
       count(t.id) FILTER(WHERE t.kind='shop') AS shops,
       count(t.id)-g.goal AS difference_before_allowlist
FROM goals g LEFT JOIN tracks t ON t.archived_at IS NULL AND lower(t.platform)=g.platform AND upper(trim(t.site))=ANY(g.markets)
GROUP BY 1,2,3 ORDER BY 1;
SELECT platform,trim(site) AS site,kind,enabled,count(*) AS n
FROM tracks WHERE archived_at IS NULL GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;
SELECT (SELECT count(*) FROM products) AS products,(SELECT count(*) FROM observations) AS observations,
       (SELECT count(*) FROM run_ranks) AS ranks,(SELECT count(*) FROM product_daily) AS days,
       (SELECT count(*) FROM runs) AS runs,(SELECT count(*) FROM metric_queue) AS metrics_waiting;
WITH w AS (SELECT id,in_top,best_rank,best_natural_rank,rank_track_id,metrics_at,last_seen_at FROM products WHERE lower(platform)='walmart' AND upper(trim(site))='US'),
last_ok AS (SELECT DISTINCT ON (track_id) id,track_id,accepted_count FROM runs
 WHERE platform='walmart' AND site='US' AND status='succeeded' AND track_id IS NOT NULL
 ORDER BY track_id,finished_at DESC NULLS LAST,leased_at DESC,id DESC),
ranked AS (SELECT rr.track_id,rr.product_id,rr.rank FROM run_ranks rr JOIN last_ok r ON r.id=rr.run_id),
-- Include dropped products and products seen only on partial/failed lists.
appearance AS (
 SELECT DISTINCT ON (rr.product_id,rr.track_id) rr.product_id,rr.track_id,rr.rank,rr.natural_rank,
        r.finished_at,r.id=last_ok.id AS is_current
 FROM run_ranks rr JOIN runs r ON r.id=rr.run_id AND r.track_id=rr.track_id
 JOIN last_ok ON last_ok.track_id=rr.track_id JOIN w ON w.id=rr.product_id
 WHERE r.status='succeeded' AND r.platform='walmart' AND r.site='US'
 ORDER BY rr.product_id,rr.track_id,r.finished_at DESC NULLS LAST,r.leased_at DESC,r.id DESC
),
representative AS (
 SELECT DISTINCT ON (product_id) product_id,track_id,rank,natural_rank FROM appearance
 ORDER BY product_id,is_current DESC,CASE WHEN is_current THEN rank END,finished_at DESC NULLS LAST,rank,track_id
),
latest_per_track AS (SELECT DISTINCT ON (track_id) id,track_id,status FROM runs
 WHERE platform='walmart' AND site='US' AND status<>'leased' AND track_id IS NOT NULL
 ORDER BY track_id,finished_at DESC NULLS LAST,id DESC)
SELECT count(*) AS walmart_us_products,
       (SELECT count(*) FROM observations o JOIN w ON w.id=o.product_id) AS observations,
       (SELECT count(*) FROM product_daily d JOIN w ON w.id=d.product_id) AS daily_rows,
       (SELECT count(*) FROM run_ranks rr JOIN w ON w.id=rr.product_id) AS rank_rows,
       (SELECT count(*) FROM metric_queue m JOIN w ON w.id=m.product_id) AS walmart_metrics_waiting,
       (SELECT count(*) FROM latest_per_track WHERE status<>'succeeded') AS latest_run_not_success,
       (SELECT count(*) FROM last_ok r WHERE accepted_count<>(SELECT count(*) FROM ranked rr WHERE rr.track_id=r.track_id)) AS last_ok_size_mismatch,
       count(*) FILTER (WHERE w.in_top IS DISTINCT FROM EXISTS (SELECT 1 FROM ranked k WHERE k.product_id=w.id)) AS in_top_mismatch,
       count(*) FILTER (WHERE ROW(w.best_rank,w.best_natural_rank,w.rank_track_id)
                        IS DISTINCT FROM ROW(b.rank,b.natural_rank,b.track_id)) AS verify_displayed_rank,
       count(*) FILTER (WHERE b.product_id IS NULL AND w.best_rank IS NOT NULL) AS rank_without_success,
       count(*) FILTER (WHERE w.last_seen_at<now()-interval '45 days' AND ROW(w.best_rank,w.best_natural_rank,w.rank_track_id)
                        IS DISTINCT FROM ROW(b.rank,b.natural_rank,b.track_id)) AS older_rank_mismatch
FROM w LEFT JOIN representative b ON b.product_id=w.id;
COMMIT;
