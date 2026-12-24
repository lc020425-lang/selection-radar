-- 017: 店铺分类标签（自营 / 福建 / 合作店 / 竞品 / 自定义）与选品库隔离控制
ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS shop_tag TEXT,
  ADD COLUMN IF NOT EXISTS exclude_from_discover BOOLEAN NOT NULL DEFAULT FALSE;

-- 存量店铺按既有命名习惯自动回填（后续可在「竞品店铺 / 采集调度」页面一键调整）
UPDATE tracks
SET shop_tag = '自营',
    exclude_from_discover = TRUE
WHERE kind = 'shop'
  AND shop_tag IS NULL
  AND btrim(name) LIKE '自-%';

UPDATE tracks
SET shop_tag = '福建',
    exclude_from_discover = TRUE
WHERE kind = 'shop'
  AND shop_tag IS NULL
  AND btrim(name) LIKE '福建-%';

UPDATE tracks
SET shop_tag = '竞品'
WHERE kind = 'shop'
  AND shop_tag IS NULL;

-- 部分索引：仅覆盖开启选品库隔离的活跃店铺，保证选品库查询零开销
CREATE INDEX IF NOT EXISTS idx_tracks_excluded_shops
  ON tracks (platform, site, lower(shop_key))
  WHERE kind = 'shop' AND exclude_from_discover = TRUE AND archived_at IS NULL;
