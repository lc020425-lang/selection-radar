-- NULL keeps existing tracks on the legacy scheduler.
ALTER TABLE tracks
  ADD COLUMN weekly_executor text CHECK (weekly_executor IN ('agent','yingdao')),
  ADD COLUMN weekly_worker text,
  ADD COLUMN weekly_size integer,
  ADD CHECK ((weekly_executor IS NULL) = (weekly_worker IS NULL)),
  ADD CHECK (weekly_size BETWEEN 1 AND target_count);

-- Keep pending work out of runs: legacy collectors can ingest partial runs.
CREATE TABLE weekly_tasks (
  week_start date NOT NULL,
  track_id bigint NOT NULL REFERENCES tracks(id),
  run_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  executor text NOT NULL,
  worker text NOT NULL,
  spec jsonb NOT NULL,
  lease_id uuid,
  expires_at timestamptz,
  result_hash text,
  outcome text CHECK (outcome IN ('published','failed')),
  PRIMARY KEY (week_start, track_id),
  CHECK ((lease_id IS NULL) = (expires_at IS NULL)),
  CHECK ((result_hash IS NULL) = (outcome IS NULL))
);
