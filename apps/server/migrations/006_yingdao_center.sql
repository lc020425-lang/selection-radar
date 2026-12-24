-- Selection Radar · 影刀后台任务管理中心（OpenAPI + Webhook 双模调度）与爬数机派单日志

CREATE TABLE IF NOT EXISTS yingdao_dispatches (
  id              BIGSERIAL PRIMARY KEY,
  track_id        BIGINT REFERENCES tracks(id) ON DELETE SET NULL,
  track_name      TEXT,
  run_id          UUID REFERENCES runs(id) ON DELETE SET NULL,
  trigger_source  TEXT NOT NULL CHECK (trigger_source IN ('manual', 'schedule', 'test', 'patrol')),
  mode            TEXT NOT NULL CHECK (mode IN ('openapi', 'webhook')),
  job_uuid        TEXT,
  status          TEXT NOT NULL DEFAULT 'triggered' CHECK (status IN ('triggered', 'queued', 'running', 'succeeded', 'failed', 'stopped')),
  request_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_body   JSONB,
  error_message   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS yingdao_dispatches_recent_idx ON yingdao_dispatches (created_at DESC);
CREATE INDEX IF NOT EXISTS yingdao_dispatches_job_idx ON yingdao_dispatches (job_uuid) WHERE job_uuid IS NOT NULL;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS yingdao_job_uuid TEXT;

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS last_triggered_at TIMESTAMPTZ;
