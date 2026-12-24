-- 012_anti_risk_governor.sql
-- 抗风控自适应调速器（Governor）、账号待验证/冷却熔断状态与风控现场截图留档表

ALTER TABLE platform_accounts
  DROP CONSTRAINT IF EXISTS platform_accounts_status_check;

ALTER TABLE platform_accounts
  ADD CONSTRAINT platform_accounts_status_check
  CHECK (status IN ('idle', 'logging_in', 'busy', 'cooling', 'needs_human'));

ALTER TABLE platform_accounts
  ADD COLUMN IF NOT EXISTS gov_interval_sec INT NOT NULL DEFAULT 45,
  ADD COLUMN IF NOT EXISTS ok_streak INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS verify_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cooling_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_gate TEXT,
  ADD COLUMN IF NOT EXISTS last_gate_url TEXT;

CREATE TABLE IF NOT EXISTS gate_events (
  id              BIGSERIAL PRIMARY KEY,
  run_id          UUID REFERENCES runs(id) ON DELETE SET NULL,
  track_id        BIGINT REFERENCES tracks(id) ON DELETE SET NULL,
  track_name      TEXT,
  account_id      INT REFERENCES platform_accounts(id) ON DELETE SET NULL,
  account_label   TEXT,
  platform        TEXT NOT NULL,
  site            CHAR(2) NOT NULL,
  gate_type       TEXT NOT NULL CHECK (gate_type IN ('verify', 'login', 'system_busy', 'rate_limit')),
  trigger_url     TEXT NOT NULL,
  page_title      TEXT,
  message         TEXT NOT NULL,
  screenshot_name TEXT,
  webhook_sent    BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gate_events_created_idx ON gate_events (created_at DESC);
CREATE INDEX IF NOT EXISTS gate_events_platform_idx ON gate_events (platform, created_at DESC);
