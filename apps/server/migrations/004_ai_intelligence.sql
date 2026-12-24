-- Selection Radar v2 · 阶段 8：AI 结构化数据整理、跨平台同款簇与全网三合一搜索情报库
-- 采用 PostgreSQL 原生 pg_trgm + JSONB GIN + 动态维度 REAL[] 向量，零外部 C 扩展依赖即可跨平台聚类与语义检索。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 单品 AI 标准化画像（去堆砌词、多语种全网搜索词、1688 找货词、结构化属性、可选 Embedding 向量）
CREATE TABLE IF NOT EXISTS product_ai_profiles (
  product_id        BIGINT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  canonical_name    TEXT NOT NULL,
  canonical_name_zh TEXT,
  category_std      TEXT,
  search_queries    JSONB NOT NULL DEFAULT '{}'::jsonb,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding         REAL[],
  model_used        TEXT,
  analyzed_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_ai_profiles_trgm_idx
  ON product_ai_profiles USING gin (canonical_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS product_ai_profiles_attr_idx
  ON product_ai_profiles USING gin (attributes);
CREATE INDEX IF NOT EXISTS product_ai_profiles_cat_idx
  ON product_ai_profiles (category_std);

-- 2. 跨平台同款商品簇（自动归并 Temu / Walmart / eBay / 美客多同款，算价差倍数与蓝海平台缺口）
CREATE TABLE IF NOT EXISTS product_clusters (
  id                 BIGSERIAL PRIMARY KEY,
  canonical_name     TEXT NOT NULL,
  title_zh           TEXT NOT NULL,
  category_std       TEXT,
  platforms          TEXT[] NOT NULL DEFAULT '{}',
  missing_platforms  TEXT[] NOT NULL DEFAULT '{}',
  product_count      INT NOT NULL DEFAULT 0,
  min_price_usd      NUMERIC(14, 2),
  max_price_usd      NUMERIC(14, 2),
  price_spread_ratio NUMERIC(10, 2),
  total_sales_7d     INT NOT NULL DEFAULT 0,
  summary            TEXT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_clusters_spread_idx
  ON product_clusters (price_spread_ratio DESC NULLS LAST, total_sales_7d DESC);

CREATE TABLE IF NOT EXISTS product_cluster_items (
  cluster_id BIGINT NOT NULL REFERENCES product_clusters(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
  similarity NUMERIC(5, 4) NOT NULL DEFAULT 1.0,
  PRIMARY KEY (cluster_id, product_id)
);

CREATE INDEX IF NOT EXISTS product_cluster_items_product_idx
  ON product_cluster_items (product_id);

-- 3. 全网搜索三合一结构化情报快照（带缓存过期时间，避免重复消耗联网搜索额度）
-- 包含三大核心维度：market_price（全网/Amazon比价）、social_painpoints（TikTok/Reddit热度与差评痛点）、supply_1688（1688成本与毛利测算）
CREATE TABLE IF NOT EXISTS web_intel_snapshots (
  id                BIGSERIAL PRIMARY KEY,
  product_id        BIGINT REFERENCES products(id) ON DELETE CASCADE,
  cluster_id        BIGINT REFERENCES product_clusters(id) ON DELETE SET NULL,
  search_plugin     TEXT NOT NULL,
  model_used        TEXT NOT NULL,
  queries_used      TEXT[] NOT NULL DEFAULT '{}',
  summary_md        TEXT NOT NULL,
  market_price      JSONB NOT NULL DEFAULT '{}'::jsonb,
  social_painpoints JSONB NOT NULL DEFAULT '{}'::jsonb,
  supply_1688       JSONB NOT NULL DEFAULT '{}'::jsonb,
  citations         JSONB NOT NULL DEFAULT '[]'::jsonb,
  fetched_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS web_intel_product_idx
  ON web_intel_snapshots (product_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS web_intel_fetched_idx
  ON web_intel_snapshots (fetched_at DESC);

-- 4. AI 选品分析问答与专题报告归档表
CREATE TABLE IF NOT EXISTS ai_reports (
  id                  BIGSERIAL PRIMARY KEY,
  kind                TEXT NOT NULL DEFAULT 'ask',
  title               TEXT NOT NULL,
  prompt              TEXT NOT NULL,
  web_search_used     BOOLEAN NOT NULL DEFAULT FALSE,
  search_plugin       TEXT,
  model_used          TEXT NOT NULL,
  answer_md           TEXT NOT NULL,
  referenced_products JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations           JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_reports_created_idx
  ON ai_reports (created_at DESC);
