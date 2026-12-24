-- 013_proxy_subscriptions.sql
-- 机场订阅链接拉取（Clash/Mihomo/V2Ray/VLESS/Trojan/SS/Hysteria2）与智能分情况节点分配

CREATE TABLE IF NOT EXISTS proxy_subscriptions (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  sub_url            TEXT NOT NULL UNIQUE,
  masked_url         TEXT NOT NULL,
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  auto_refresh_hours INT NOT NULL DEFAULT 12 CHECK (auto_refresh_hours BETWEEN 0 AND 168),
  traffic_used_gb    NUMERIC(12, 2),
  traffic_total_gb   NUMERIC(12, 2),
  expires_at         TIMESTAMPTZ,
  last_synced_at     TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE proxies
  ADD COLUMN IF NOT EXISTS subscription_id INT REFERENCES proxy_subscriptions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS sub_node_name TEXT,
  ADD COLUMN IF NOT EXISTS sub_port INT,
  ADD COLUMN IF NOT EXISTS protocol TEXT,
  ADD COLUMN IF NOT EXISTS latency_ms INT,
  ADD COLUMN IF NOT EXISTS quality_tier TEXT;

CREATE INDEX IF NOT EXISTS proxies_subscription_idx ON proxies (subscription_id);
