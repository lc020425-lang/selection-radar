-- Selection Radar v2 · 初始结构
-- 原则：observations 只追加，是所有派生数据的来源；products 存身份与最新状态及派生指标；
-- 人工数据（关注、备注、成本、校正标题）放在 product_notes，清理采集数据时保留。

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------ 账号与会话
CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

-- ------------------------------------------------------------ 采集节点（每台采集机一把密钥）
CREATE TABLE nodes (
  id           BIGSERIAL PRIMARY KEY,
  label        TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  version      TEXT,
  status       JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- ------------------------------------------------------------ 设置与汇率
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE exchange_rates (
  currency     CHAR(3) PRIMARY KEY,
  usd_per_unit NUMERIC(20, 10) NOT NULL CHECK (usd_per_unit > 0),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------ 采集任务（一个列表页 URL）
CREATE TABLE tracks (
  id                   BIGSERIAL PRIMARY KEY,
  platform             TEXT NOT NULL,
  site                 CHAR(2) NOT NULL,
  name                 TEXT NOT NULL,
  url                  TEXT NOT NULL,
  target_count         INT NOT NULL DEFAULT 200 CHECK (target_count BETWEEN 10 AND 1000),
  max_pages            INT NOT NULL DEFAULT 10 CHECK (max_pages BETWEEN 1 AND 50),
  interval_hours       INT NOT NULL DEFAULT 24 CHECK (interval_hours >= 1),
  priority             SMALLINT NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  review_to_sale_ratio NUMERIC(8, 2) NOT NULL DEFAULT 45,
  next_due_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  fail_streak          INT NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at          TIMESTAMPTZ
);
CREATE UNIQUE INDEX tracks_platform_url_uniq ON tracks (platform, url) WHERE archived_at IS NULL;
CREATE INDEX tracks_due_idx ON tracks (next_due_at, priority DESC) WHERE enabled AND archived_at IS NULL;

-- ------------------------------------------------------------ 采集运行（租约）
CREATE TABLE runs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  track_id         BIGINT REFERENCES tracks(id) ON DELETE SET NULL,
  platform         TEXT NOT NULL,
  site             CHAR(2) NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('leased', 'succeeded', 'partial', 'blocked', 'failed', 'expired', 'cancelled')),
  node_id          BIGINT REFERENCES nodes(id) ON DELETE SET NULL,
  target_count     INT NOT NULL,
  leased_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  heartbeat_at     TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  end_reason       TEXT,
  message          TEXT,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  pages            INT NOT NULL DEFAULT 0,
  observed_count   INT NOT NULL DEFAULT 0,
  accepted_count   INT NOT NULL DEFAULT 0,
  progress         JSONB NOT NULL DEFAULT '{}'::jsonb
);
-- 同一任务同时只能有一个进行中的运行
CREATE UNIQUE INDEX runs_one_active_per_track ON runs (track_id) WHERE status = 'leased';
CREATE INDEX runs_track_leased_idx ON runs (track_id, leased_at DESC);
CREATE INDEX runs_status_expiry_idx ON runs (lease_expires_at) WHERE status = 'leased';
CREATE INDEX runs_leased_at_idx ON runs (leased_at DESC);

-- ------------------------------------------------------------ 商品
CREATE TABLE products (
  id               BIGSERIAL PRIMARY KEY,
  platform         TEXT NOT NULL,
  site             CHAR(2) NOT NULL,
  external_id      TEXT NOT NULL,
  title            TEXT NOT NULL,
  title_zh         TEXT,
  title_zh_source  TEXT CHECK (title_zh_source IN ('source', 'machine', 'manual')),
  title_retry_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  title_attempts   INT NOT NULL DEFAULT 0,
  url              TEXT,
  image            TEXT,
  currency         CHAR(3),
  price            NUMERIC(14, 2),
  list_price       NUMERIC(14, 2),
  price_usd        NUMERIC(14, 2),
  sold_total       BIGINT,
  sold_precision   TEXT,
  sold_capped      BOOLEAN NOT NULL DEFAULT FALSE,
  recent_sold      JSONB,
  reviews          INT,
  rating           NUMERIC(3, 2),
  stock            INT,
  sponsored        BOOLEAN NOT NULL DEFAULT FALSE,
  shop_id          TEXT,
  shop_name        TEXT,
  seller_type      TEXT,
  category_path    TEXT,
  badges           TEXT[] NOT NULL DEFAULT '{}',
  ext              JSONB NOT NULL DEFAULT '{}'::jsonb,
  listed_at        TIMESTAMPTZ,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  detail_seen_at   TIMESTAMPTZ,
  -- 派生指标（由后台任务从 observations / run_ranks 重算）
  sold_1d          NUMERIC(14, 2),
  sold_7d          NUMERIC(14, 2),
  sold_7d_prev     NUMERIC(14, 2),
  sold_30d         NUMERIC(14, 2),
  sold_precision_7d TEXT,
  sales_growth_7d  NUMERIC(12, 4),
  reviews_7d       NUMERIC(14, 2),
  reviews_30d      NUMERIC(14, 2),
  sales_7d         INT,
  sales_7d_basis   TEXT,
  sales_7d_precision TEXT,
  best_rank        INT,
  best_natural_rank INT,
  rank_track_id    BIGINT REFERENCES tracks(id) ON DELETE SET NULL,
  rank_delta_7d    INT,
  rank_new_entry   BOOLEAN NOT NULL DEFAULT FALSE,
  in_top           BOOLEAN NOT NULL DEFAULT FALSE,
  is_new           BOOLEAN NOT NULL DEFAULT FALSE,
  score            NUMERIC(6, 2) NOT NULL DEFAULT 0,
  metrics_at       TIMESTAMPTZ,
  UNIQUE (platform, site, external_id)
);
CREATE INDEX products_score_idx ON products (score DESC);
CREATE INDEX products_platform_idx ON products (platform, site, score DESC);
CREATE INDEX products_rank_delta_idx ON products (rank_delta_7d DESC NULLS LAST) WHERE rank_delta_7d > 0;
CREATE INDEX products_new_idx ON products (sales_7d DESC NULLS LAST) WHERE is_new;
CREATE INDEX products_last_seen_idx ON products (last_seen_at DESC);
CREATE INDEX products_title_pending_idx ON products (title_retry_at) WHERE title_zh IS NULL;

CREATE TABLE product_notes (
  product_id        BIGINT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  watch             TEXT CHECK (watch IN ('starred', 'candidate', 'ignored')),
  note              TEXT,
  tags              TEXT[] NOT NULL DEFAULT '{}',
  supply_cost_cny   NUMERIC(14, 2),
  shipping_cost_cny NUMERIC(14, 2),
  fee_rate          NUMERIC(5, 4),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX product_notes_watch_idx ON product_notes (watch) WHERE watch IS NOT NULL;

-- ------------------------------------------------------------ 观测记录（只追加）
CREATE TABLE observations (
  id             BIGSERIAL PRIMARY KEY,
  product_id     BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  run_id         UUID REFERENCES runs(id) ON DELETE SET NULL,
  node_id        BIGINT REFERENCES nodes(id) ON DELETE SET NULL,
  observed_at    TIMESTAMPTZ NOT NULL,
  obs_date       DATE NOT NULL,
  source         TEXT NOT NULL,
  depth          TEXT NOT NULL,
  page           INT,
  idx            INT,
  sponsored      BOOLEAN NOT NULL DEFAULT FALSE,
  price          NUMERIC(14, 2),
  currency       CHAR(3),
  price_usd      NUMERIC(14, 2),
  sold           BIGINT,
  sold_precision TEXT,
  sold_capped    BOOLEAN NOT NULL DEFAULT FALSE,
  sold_raw       TEXT,
  reviews        INT,
  rating         NUMERIC(3, 2),
  stock          INT,
  page_url       TEXT
);
CREATE INDEX observations_product_idx ON observations (product_id, observed_at DESC);
CREATE INDEX observations_run_idx ON observations (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX observations_date_idx ON observations (obs_date);

-- ------------------------------------------------------------ 运行排名（运行结束时按页码+位置计算）
CREATE TABLE run_ranks (
  run_id       UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  track_id     BIGINT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  rank_date    DATE NOT NULL,
  product_id   BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  rank         INT NOT NULL,
  natural_rank INT,
  sponsored    BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (run_id, product_id)
);
CREATE INDEX run_ranks_track_date_idx ON run_ranks (track_id, rank_date DESC);
CREATE INDEX run_ranks_product_idx ON run_ranks (product_id, rank_date DESC);

-- ------------------------------------------------------------ 日指标（可随时由 observations 重建）
CREATE TABLE product_daily (
  product_id      BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  day             DATE NOT NULL,
  sold_total      BIGINT,
  sold_precision  TEXT,
  daily_sold      NUMERIC(14, 2),
  daily_precision TEXT,
  reviews         INT,
  daily_reviews   NUMERIC(14, 2),
  rating          NUMERIC(3, 2),
  price_usd       NUMERIC(14, 2),
  interpolated    BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (product_id, day)
);

-- 待重算指标的商品
CREATE TABLE metric_queue (
  product_id BIGINT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  queued_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------ 事件日志（关键操作与采集事件，不记每次请求）
CREATE TABLE events (
  id      BIGSERIAL PRIMARY KEY,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  level   TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  kind    TEXT NOT NULL,
  actor   TEXT,
  message TEXT NOT NULL,
  detail  JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX events_at_idx ON events (at DESC);
