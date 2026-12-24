-- Selection Radar v3 · 查询索引优化、类目非空约束与用户自定义选品视图持久化
-- 幂等 PostgreSQL 16 迁移：安全兼容新库与存量库。

-- 1. 规范化 products.category 为非空默认值，允许 btree 复合索引直接命中 p.category = ANY(...)
UPDATE products
   SET category = '未分类'
 WHERE category IS NULL OR btrim(category) = '';

ALTER TABLE products
  ALTER COLUMN category SET DEFAULT '未分类';

ALTER TABLE products
  ALTER COLUMN category SET NOT NULL;

-- 2. 类目筛选 + 潜力分排序复合索引
CREATE INDEX IF NOT EXISTS products_category_score_id_idx
  ON products (category, score DESC, id DESC);

-- 3. 店铺雷达函数索引（消除 listShops 全表扫描与重复 LATERAL）
CREATE INDEX IF NOT EXISTS products_shop_name_lower_idx
  ON products (platform, site, lower(btrim(shop_name)))
  WHERE shop_name IS NOT NULL AND btrim(shop_name) <> '';

CREATE INDEX IF NOT EXISTS products_shop_id_lower_idx
  ON products (platform, site, lower(shop_id))
  WHERE shop_id IS NOT NULL AND shop_id <> '';

-- 4. 关键词模糊检索 GIN Trigram 索引（pg_trgm 已在 004 启用）与外部 ID 精确检索索引
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS products_title_trgm_idx
  ON products USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS products_title_zh_trgm_idx
  ON products USING gin (title_zh gin_trgm_ops)
  WHERE title_zh IS NOT NULL;

CREATE INDEX IF NOT EXISTS products_shop_name_trgm_idx
  ON products USING gin (shop_name gin_trgm_ops)
  WHERE shop_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS products_external_id_idx
  ON products (external_id);

-- 5. 按用户隔离的选品快捷筛选视图
CREATE TABLE IF NOT EXISTS user_saved_views (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  filters    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

CREATE INDEX IF NOT EXISTS user_saved_views_user_updated_idx
  ON user_saved_views (user_id, updated_at DESC);
