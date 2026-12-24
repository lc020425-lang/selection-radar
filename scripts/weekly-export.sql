-- psql -X -q -f weekly-export.sql > weekly-before.csv
-- Schema 019. Keep the original file outside the repository. No URLs, tokens or lease IDs.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout='25s';
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=public,pg_catalog;
COPY (
  SELECT t.id AS track_id,t.platform,trim(t.site) AS site,t.enabled AS was_enabled,
         t.weekly_executor AS was_executor,t.weekly_worker AS was_worker,t.weekly_size AS was_size,
         (SELECT count(*) FROM runs r WHERE r.track_id=t.id) AS run_count,
         (SELECT count(*) FROM weekly_tasks q WHERE q.track_id=t.id) AS task_count,
         NULL::text AS new_worker
    FROM tracks t WHERE t.archived_at IS NULL ORDER BY t.id
) TO STDOUT WITH (FORMAT csv,HEADER);
COMMIT;
