-- 010_platform_accounts.sql
-- 四大电商平台买家登录账号池（持久化登录态 Profile + 固定代理防串号）与任务绑定

CREATE TABLE IF NOT EXISTS platform_accounts (
  id             SERIAL PRIMARY KEY,
  platform       TEXT NOT NULL,
  site           TEXT NOT NULL DEFAULT 'US',
  label          TEXT NOT NULL,
  account_hint   TEXT,
  profile_key    TEXT NOT NULL UNIQUE,
  proxy_id       INT REFERENCES proxies(id) ON DELETE SET NULL,
  proxy_url      TEXT,
  proxy_label    TEXT,
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  login_state    TEXT NOT NULL DEFAULT 'unverified' CHECK (login_state IN ('unverified', 'logged_in', 'expired')),
  status         TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'logging_in', 'busy')),
  cookie_count   INT NOT NULL DEFAULT 0,
  last_login_at  TIMESTAMPTZ,
  last_used_at   TIMESTAMPTZ,
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_accounts_lookup_idx
  ON platform_accounts (platform, site, enabled, login_state);

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS account_id INT REFERENCES platform_accounts(id) ON DELETE SET NULL;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS account_id INT REFERENCES platform_accounts(id) ON DELETE SET NULL;
