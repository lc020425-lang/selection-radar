ALTER TABLE weekly_tasks
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  ADD COLUMN retry_after timestamptz,
  ADD COLUMN actual_count integer CHECK (actual_count IS NULL OR actual_count >= 1),
  ADD COLUMN exhausted boolean NOT NULL DEFAULT false,
  ADD COLUMN last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_:-]{1,64}$');

CREATE INDEX IF NOT EXISTS weekly_tasks_claim_idx
  ON weekly_tasks (week_start, executor, worker)
  WHERE outcome IS NULL;

ALTER TABLE products ADD COLUMN rank_interval_days integer;
