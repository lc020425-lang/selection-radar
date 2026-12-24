-- Selection Radar v3 · 商品类目筛选、榜单类目分组与人工覆写支持
-- 原则：idempotent ALTER / CREATE INDEX，存量数据在服务启动或接口首次访问时自动回填。

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS category_group TEXT;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS category TEXT,
  ADD COLUMN IF NOT EXISTS category_source TEXT,
  ADD COLUMN IF NOT EXISTS category_manual TEXT;

CREATE INDEX IF NOT EXISTS products_category_idx
  ON products (category);

CREATE INDEX IF NOT EXISTS products_category_manual_idx
  ON products (category_manual)
  WHERE category_manual IS NOT NULL;
