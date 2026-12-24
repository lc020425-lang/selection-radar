/**
 * 店铺选品库隔离单源判断工具：
 * 凡是归属于「已开启不进入选品库（exclude_from_discover = TRUE）」的活跃店铺的商品，
 * 均通过统一 SQL 谓词与公共选品库、类目统计、CSV 导出、榜单活跃卖家及 AI 选品检索隔离。
 */
export function excludedShopProductSql(productAlias = 'p'): string {
  return `EXISTS (
    SELECT 1
    FROM tracks ex_t
    WHERE ex_t.kind = 'shop'
      AND ex_t.exclude_from_discover = TRUE
      AND ex_t.archived_at IS NULL
      AND ex_t.platform = ${productAlias}.platform
      AND ex_t.site = ${productAlias}.site
      AND (
        ${productAlias}.rank_track_id = ex_t.id
        OR EXISTS (
          SELECT 1
          FROM run_ranks ex_rr
          WHERE ex_rr.product_id = ${productAlias}.id
            AND ex_rr.track_id = ex_t.id
        )
        OR (
          ex_t.shop_key IS NOT NULL
          AND ex_t.shop_key <> ''
          AND ${productAlias}.shop_id IS NOT NULL
          AND ${productAlias}.shop_id <> ''
          AND lower(${productAlias}.shop_id) = lower(ex_t.shop_key)
        )
        OR (
          ${productAlias}.shop_name IS NOT NULL
          AND btrim(${productAlias}.shop_name) <> ''
          AND lower(btrim(${productAlias}.shop_name)) = lower(btrim(ex_t.name))
        )
      )
  )`;
}

export function normalizeShopTag(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 30);
  return clean.length > 0 ? clean : null;
}
