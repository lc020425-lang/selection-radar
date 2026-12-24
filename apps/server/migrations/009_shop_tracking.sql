-- 009_shop_tracking.sql
-- 四大平台竞品店铺定向跟踪（Temu / Walmart / eBay / Mercado Libre）

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'list' CHECK (kind IN ('list', 'shop'));

ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS shop_key TEXT;

CREATE INDEX IF NOT EXISTS tracks_kind_idx
  ON tracks (kind, platform)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS products_shop_id_idx
  ON products (platform, site, shop_id)
  WHERE shop_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS products_shop_name_idx
  ON products (platform, site, lower(shop_name))
  WHERE shop_name IS NOT NULL;
