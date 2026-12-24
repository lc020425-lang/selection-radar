-- Selection Radar · 可插拔采集引擎（内置 Patchright 反指纹内核 + 商业抓取 API + 独立代理 IP 池），彻底告别比特指纹浏览器依赖

CREATE TABLE IF NOT EXISTS proxies (
  id              BIGSERIAL PRIMARY KEY,
  label           TEXT NOT NULL,
  proxy_url       TEXT NOT NULL,
  masked_label    TEXT NOT NULL,
  country         CHAR(2),
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  status          TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy', 'cooldown', 'error')),
  cooldown_until  TIMESTAMPTZ,
  health_score    SMALLINT NOT NULL DEFAULT 100 CHECK (health_score BETWEEN 0 AND 100),
  daily_runs      INT NOT NULL DEFAULT 0,
  daily_runs_date DATE NOT NULL DEFAULT CURRENT_DATE,
  last_used_at    TIMESTAMPTZ,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS proxies_pool_idx ON proxies (enabled, status, country, health_score DESC);

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS proxy_id BIGINT REFERENCES proxies(id) ON DELETE SET NULL;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS proxy_id BIGINT REFERENCES proxies(id) ON DELETE SET NULL;
