-- Schema 019 only. Read docs/weekly-cutover.md first. All collectors and writers must be stopped.
-- Read the reviewed weekly-plan.csv from the psql client's working directory.
-- No commit unless both -v operation=switch|restore and -v apply=true are explicitly supplied.
\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply false
\endif
\if :{?biz_tz}
\else
\set biz_tz 'Asia/Shanghai'
\endif
BEGIN;
SET LOCAL statement_timeout='25s';
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=public,pg_catalog;
CREATE TEMP TABLE route_options ON COMMIT DROP AS
 SELECT :'operation'::text AS operation, :'expected_count'::integer AS expected_count,
        :'biz_tz'::text AS biz_tz, :'apply'::boolean AS apply;
CREATE TEMP TABLE route_plan(
  track_id bigint PRIMARY KEY, platform text NOT NULL, site text NOT NULL,
  was_enabled boolean NOT NULL, was_executor text, was_worker text, was_size integer,
  run_count bigint NOT NULL, task_count bigint NOT NULL, new_worker text
) ON COMMIT DROP;
\copy route_plan FROM 'weekly-plan.csv' WITH (FORMAT csv, HEADER MATCH)
LOCK TABLE weekly_tasks,tracks,runs,metric_queue IN SHARE ROW EXCLUSIVE MODE;
DO $validate$
DECLARE
  opt route_options%ROWTYPE;
  start_of_week date;
BEGIN
  SELECT * INTO STRICT opt FROM route_options;
  start_of_week := date_trunc('week',clock_timestamp() AT TIME ZONE opt.biz_tz)::date;
  IF opt.operation NOT IN ('switch','restore') OR opt.expected_count<1
     OR (SELECT count(*) FROM route_plan)<>opt.expected_count THEN
    RAISE EXCEPTION 'Invalid operation or plan size';
  END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE name='019_weekly_hardening.sql') THEN
    RAISE EXCEPTION 'Expected migration 019';
  END IF;
  IF EXISTS (SELECT FROM runs WHERE status='leased')
     OR EXISTS (SELECT FROM weekly_tasks WHERE outcome IS NULL AND
       (expires_at>clock_timestamp() OR retry_after>clock_timestamp() OR week_start>=start_of_week))
     OR EXISTS (SELECT FROM metric_queue) THEN
    RAISE EXCEPTION 'Drain leases, open/retrying work and pending metrics before a routing change';
  END IF;
  IF EXISTS (
    SELECT FROM route_plan p WHERE NOT (
      (p.platform IN ('amazon','ebay','temu','walmart') AND p.site='US') OR
      (p.platform='mercadolibre' AND p.site IN ('MX','BR'))
    ) OR (p.platform<>'walmart' AND (NOT p.was_enabled OR p.new_worker IS NULL
      OR p.new_worker !~ '^[A-Za-z0-9_-]{1,80}$'))
      OR (p.platform='walmart' AND p.new_worker IS NOT NULL)
  ) THEN RAISE EXCEPTION 'Out-of-scope market, disabled source or invalid target identity'; END IF;
  IF EXISTS (SELECT FROM tracks t WHERE lower(t.platform)='walmart' AND upper(trim(t.site))='US'
             AND t.archived_at IS NULL AND NOT EXISTS (SELECT FROM route_plan p WHERE p.track_id=t.id)) THEN
    RAISE EXCEPTION 'Include every unarchived Walmart US track, with new_worker empty';
  END IF;
  IF EXISTS (
    SELECT FROM route_plan p LEFT JOIN tracks t ON t.id=p.track_id
    WHERE t.id IS NULL OR t.archived_at IS NOT NULL OR t.platform<>p.platform OR trim(t.site)<>p.site
       OR p.run_count<>(SELECT count(*) FROM runs r WHERE r.track_id=p.track_id)
       OR p.task_count<>(SELECT count(*) FROM weekly_tasks q WHERE q.track_id=p.track_id)
       OR EXISTS (SELECT FROM weekly_tasks q WHERE q.track_id=p.track_id AND q.outcome IS NULL)
       OR (opt.operation='switch' AND ROW(t.enabled,t.weekly_executor,t.weekly_worker,t.weekly_size)
           IS DISTINCT FROM ROW(p.was_enabled,p.was_executor,p.was_worker,p.was_size))
       OR (opt.operation='restore' AND ROW(t.enabled,t.weekly_executor,t.weekly_worker,t.weekly_size)
           IS DISTINCT FROM ROW(p.platform<>'walmart',
             CASE WHEN p.platform='temu' THEN 'yingdao' WHEN p.platform<>'walmart' THEN 'agent' END,
             p.new_worker, CASE WHEN p.platform<>'walmart' THEN p.was_size END))
  ) THEN RAISE EXCEPTION 'Track drift, unfinished history or changed run/task count. Reconcile before continuing.'; END IF;
  IF EXISTS (
    SELECT FROM route_plan p JOIN settings s ON s.key='weekly.pause.'||p.platform||':'||p.site
    WHERE p.platform<>'walmart' AND coalesce((s.value->>'retryAt')::timestamptz,'infinity'::timestamptz)>clock_timestamp()
  ) THEN RAISE EXCEPTION 'Active market hold. Do not change the route to avoid it.'; END IF;
END $validate$;

-- Walmart stays disabled in both directions. Never modify unrelated tracks or receipts.
UPDATE tracks t SET enabled=CASE WHEN p.platform='walmart' THEN false ELSE p.was_enabled END,
  weekly_executor=CASE WHEN p.platform='walmart' THEN NULL WHEN o.operation='restore' THEN p.was_executor
                       WHEN p.platform='temu' THEN 'yingdao' ELSE 'agent' END,
  weekly_worker=CASE WHEN p.platform='walmart' THEN NULL WHEN o.operation='restore' THEN p.was_worker ELSE p.new_worker END,
  weekly_size=CASE WHEN p.platform='walmart' THEN NULL ELSE p.was_size END,
  updated_at=now()
FROM route_plan p CROSS JOIN route_options o WHERE t.id=p.track_id;
SELECT t.platform,trim(t.site) AS site,t.enabled,t.weekly_executor,count(*) AS reviewed_tracks
FROM tracks t JOIN route_plan p ON p.track_id=t.id GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;
\if :apply
COMMIT;
\else
ROLLBACK;
\endif
