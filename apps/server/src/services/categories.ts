import type {
  BatchProductCategoryResponse,
  CategoriesResponse,
  CategoryCount,
  CategorySource,
  ManageCategoryRequest,
  ManageCategoryResponse,
  ReclassifyResponse,
} from '@radar/contracts';
import { HOT_CATEGORY_PRESETS } from '@radar/contracts';
import {
  STANDARD_CATEGORIES,
  UNCATEGORIZED,
  buildAllCategories,
  normalizeTrackCategoryGroup,
  resolveProductCategory,
  validateCategoryName,
} from '@radar/domain';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest } from '../http';
import { excludedShopProductSql } from './shopIsolation';

const CUSTOM_CATEGORIES_KEY = 'custom_categories';
const STANDARD_SET = new Set<string>(STANDARD_CATEGORIES);
const STANDARD_ORDER = new Map<string, number>(STANDARD_CATEGORIES.map((c, idx) => [c, idx]));

/** Load persisted custom category list from settings table (`key = 'custom_categories'`). */
export async function loadCustomCategories(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', [CUSTOM_CATEGORIES_KEY]);
  const raw = rows[0]?.value;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean || clean.includes(',') || STANDARD_SET.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export async function saveCustomCategories(db: Queryable, categories: readonly string[]): Promise<string[]> {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of categories) {
    const c = raw.replace(/\s+/g, ' ').trim();
    if (!c || c.includes(',') || STANDARD_SET.has(c) || seen.has(c)) continue;
    seen.add(c);
    clean.push(c);
  }
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [CUSTOM_CATEGORIES_KEY, JSON.stringify(clean)],
  );
  return clean;
}

export interface CategoryStats {
  avgPriceUsd: number | null;
  avgScore: number | null;
  totalSales7d: number;
  newCount: number;
}

/** Sort facet counts cleanly: active non-uncategorized by count desc -> standard order -> name; '未分类' always last. */
export function buildSortedCategoryCounts(
  countMap: ReadonlyMap<string, number>,
  customCategories: readonly string[],
  statsMap?: ReadonlyMap<string, CategoryStats>,
): CategoryCount[] {
  const customSet = new Set(customCategories);
  const names = new Set<string>([...countMap.keys(), ...customCategories]);
  return [...names]
    .sort((a, b) => {
      const aUncat = a === UNCATEGORIZED ? 1 : 0;
      const bUncat = b === UNCATEGORIZED ? 1 : 0;
      if (aUncat !== bUncat) return aUncat - bUncat;
      const ca = countMap.get(a) ?? 0;
      const cb = countMap.get(b) ?? 0;
      if (ca !== cb) return cb - ca;
      const oa = STANDARD_ORDER.get(a) ?? 1000;
      const ob = STANDARD_ORDER.get(b) ?? 1000;
      if (oa !== ob) return oa - ob;
      return a.localeCompare(b, 'zh-Hans-CN');
    })
    .map((name) => {
      const stats = statsMap?.get(name);
      return {
        name,
        count: countMap.get(name) ?? 0,
        isCustom: customSet.has(name),
        ...(stats
          ? {
              avgPriceUsd: stats.avgPriceUsd,
              avgScore: stats.avgScore,
              totalSales7d: stats.totalSales7d,
              newCount: stats.newCount,
            }
          : {}),
      };
    });
}

/** Infer category_group for a track URL/name using HOT_CATEGORY_PRESETS or keyword rules. */
export function inferTrackCategoryGroup(
  url?: string | null,
  name?: string | null,
  explicit?: string | null,
  kind?: string | null,
): string | null {
  const normExplicit = normalizeTrackCategoryGroup(explicit);
  if (normExplicit) return normExplicit;

  // 竞品店铺通常跨多个品类销售，除非用户显式指定，不按店铺名称强行推断类目
  if (kind === 'shop') return null;

  const trimmedUrl = (url ?? '').trim();
  const trimmedName = (name ?? '').trim();
  if (trimmedUrl) {
    const byUrl = HOT_CATEGORY_PRESETS.find((p) => p.url === trimmedUrl);
    if (byUrl) return normalizeTrackCategoryGroup(byUrl.categoryGroup);
  }
  if (trimmedName) {
    const byName = HOT_CATEGORY_PRESETS.find((p) => p.name === trimmedName);
    if (byName) return normalizeTrackCategoryGroup(byName.categoryGroup);
    const resolved = resolveProductCategory({ trackName: trimmedName });
    if (resolved.category !== UNCATEGORIZED) return resolved.category;
  }
  return null;
}

interface ProductCatSourceRow {
  id: number;
  title: string;
  category_path: string | null;
  category_manual: string | null;
  ai_category_std: string | null;
  track_category_group: string | null;
  track_name: string | null;
}

/** Recompute and persist products.category + category_source for a list of product IDs. */
export async function recomputeProductCategories(db: Queryable, productIds: readonly number[]): Promise<number> {
  if (productIds.length === 0) return 0;
  const { rows } = await db.query<ProductCatSourceRow>(
    `SELECT p.id,
            p.title,
            p.category_path,
            p.category_manual,
            ap.category_std AS ai_category_std,
            COALESCE(rt.category_group, rr_track.category_group) AS track_category_group,
            COALESCE(
              CASE WHEN rt.kind = 'list' THEN rt.name ELSE NULL END,
              CASE WHEN rr_track.kind = 'list' THEN rr_track.name ELSE NULL END
            ) AS track_name
     FROM products p
     LEFT JOIN product_ai_profiles ap ON ap.product_id = p.id
     LEFT JOIN tracks rt ON rt.id = p.rank_track_id
     LEFT JOIN LATERAL (
       SELECT t2.category_group, t2.name, t2.kind
       FROM run_ranks rr
       JOIN tracks t2 ON t2.id = rr.track_id
       WHERE rr.product_id = p.id
       ORDER BY (t2.category_group IS NOT NULL) DESC, (t2.kind = 'list') DESC, rr.rank_date DESC
       LIMIT 1
     ) rr_track ON TRUE
     WHERE p.id = ANY($1::bigint[])`,
    [productIds],
  );
  if (rows.length === 0) return 0;

  const ids: number[] = [];
  const cats: string[] = [];
  const srcs: CategorySource[] = [];
  for (const r of rows) {
    const resolved = resolveProductCategory({
      manual: r.category_manual,
      aiCategoryStd: r.ai_category_std,
      trackCategoryGroup: r.track_category_group,
      trackName: r.track_name,
      categoryPath: r.category_path,
      title: r.title,
    });
    ids.push(r.id);
    cats.push(resolved.category);
    srcs.push(resolved.categorySource);
  }

  const res = await db.query(
    `UPDATE products AS p
     SET category = u.category,
         category_source = u.category_source
     FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, category, category_source)
     WHERE p.id = u.id
       AND (p.category IS DISTINCT FROM u.category OR p.category_source IS DISTINCT FROM u.category_source)`,
    [ids, cats, srcs],
  );
  return res.rowCount ?? ids.length;
}

/**
 * Idempotent startup backfill:
 * 1) Backfills tracks.category_group where NULL (list tracks only) using HOT_CATEGORY_PRESETS & title rules
 * 2) Backfills products.category / category_source where NULL, empty, or source missing
 */
export async function backfillCategories(db: Db): Promise<{ tracksUpdated: number; productsUpdated: number }> {
  let tracksUpdated = 0;
  const { rows: trackRows } = await db.query<{ id: number; url: string; name: string; kind?: string }>(
    `SELECT id, url, name, kind FROM tracks WHERE category_group IS NULL AND kind = 'list'`,
  );
  for (const tr of trackRows) {
    const grp = inferTrackCategoryGroup(tr.url, tr.name, null, tr.kind ?? 'list');
    if (grp) {
      await db.query('UPDATE tracks SET category_group = $2 WHERE id = $1 AND category_group IS NULL', [tr.id, grp]);
      tracksUpdated++;
    }
  }

  let productsUpdated = 0;
  for (;;) {
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM products
       WHERE category IS NULL OR btrim(category) = '' OR category_source IS NULL
       ORDER BY id ASC
       LIMIT 500`,
    );
    if (rows.length === 0) break;
    productsUpdated += await recomputeProductCategories(
      db,
      rows.map((r) => r.id),
    );
  }

  return { tracksUpdated, productsUpdated };
}

/**
 * Re-run category rules on all non-manual products & untagged list tracks.
 * Preserves all user `category_manual` overrides strictly.
 */
export async function reclassifyAllCategories(db: Db, userId?: number): Promise<ReclassifyResponse> {
  let tracksUpdated = 0;
  const { rows: trackRows } = await db.query<{ id: number; url: string; name: string; kind?: string }>(
    `SELECT id, url, name, kind FROM tracks WHERE category_group IS NULL AND kind = 'list' AND archived_at IS NULL`,
  );
  for (const tr of trackRows) {
    const grp = inferTrackCategoryGroup(tr.url, tr.name, null, tr.kind ?? 'list');
    if (grp) {
      const res = await db.query('UPDATE tracks SET category_group = $2 WHERE id = $1 AND category_group IS NULL', [tr.id, grp]);
      tracksUpdated += res.rowCount ?? 1;
    }
  }

  let productsUpdated = 0;
  let lastId = 0;
  for (;;) {
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM products
       WHERE category_manual IS NULL AND id > $1
       ORDER BY id ASC
       LIMIT 500`,
      [lastId],
    );
    if (rows.length === 0) break;
    const ids = rows.map((r) => Number(r.id));
    lastId = ids[ids.length - 1]!;
    productsUpdated += await recomputeProductCategories(db, ids);
  }

  const summary = await getCategoriesSummary(db, userId);
  return {
    ok: true,
    tracksUpdated,
    productsUpdated,
    categories: summary.categories,
    allCategories: summary.allCategories,
    customCategories: summary.customCategories,
  };
}

interface CategoryAggRow {
  cat: string;
  n: number;
  avg_price_usd: number | null;
  avg_score: number | null;
  total_sales_7d: number | null;
  new_count: number | null;
}

const optNum = (v: unknown): number | null => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/** Return overall category counts + per-category analytics + full taxonomy for GET /api/categories. */
export async function getCategoriesSummary(db: Queryable, userId?: number): Promise<CategoriesResponse> {
  const [customCategories, countRes] = await Promise.all([
    loadCustomCategories(db),
    userId != null
      ? db.query<CategoryAggRow>(
          `SELECT p.category AS cat,
                  count(*)::int AS n,
                  round(avg(p.price_usd)::numeric, 2)::float8 AS avg_price_usd,
                  round(avg(p.score)::numeric, 1)::float8 AS avg_score,
                  COALESCE(sum(p.sales_7d), 0)::int AS total_sales_7d,
                  count(*) FILTER (WHERE p.is_new OR p.first_seen_at >= now() - interval '7 days')::int AS new_count
           FROM products p
           LEFT JOIN product_notes n ON n.product_id = p.id AND n.user_id = $1
           WHERE n.watch IS DISTINCT FROM 'ignored'
             AND NOT (${excludedShopProductSql('p')})
           GROUP BY p.category`,
          [userId],
        )
      : db.query<CategoryAggRow>(
          `SELECT p.category AS cat,
                  count(*)::int AS n,
                  round(avg(p.price_usd)::numeric, 2)::float8 AS avg_price_usd,
                  round(avg(p.score)::numeric, 1)::float8 AS avg_score,
                  COALESCE(sum(p.sales_7d), 0)::int AS total_sales_7d,
                  count(*) FILTER (WHERE p.is_new OR p.first_seen_at >= now() - interval '7 days')::int AS new_count
           FROM products p
           WHERE NOT (${excludedShopProductSql('p')})
           GROUP BY p.category`,
        ),
  ]);

  const countMap = new Map<string, number>();
  const statsMap = new Map<string, CategoryStats>();
  for (const r of countRes.rows) {
    const cat = (r.cat ?? '').trim() || UNCATEGORIZED;
    countMap.set(cat, (countMap.get(cat) ?? 0) + (Number(r.n) || 0));
    statsMap.set(cat, {
      avgPriceUsd: optNum(r.avg_price_usd),
      avgScore: optNum(r.avg_score),
      totalSales7d: Number(r.total_sales_7d ?? 0) || 0,
      newCount: Number(r.new_count ?? 0) || 0,
    });
  }
  return {
    categories: buildSortedCategoryCounts(countMap, customCategories, statsMap),
    allCategories: buildAllCategories(customCategories),
    customCategories,
    standardCategories: [...STANDARD_CATEGORIES],
  };
}

/** Set or reset (category = null | '') manual category for one or more products. */
export async function setProductsCategory(
  db: Db,
  ids: readonly number[],
  rawCategory: string | null,
): Promise<BatchProductCategoryResponse> {
  const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) {
    throw badRequest('请至少选择一个有效商品');
  }

  const trimmed = rawCategory == null ? '' : rawCategory.trim();
  let validatedCategory: string | null = null;
  if (trimmed) {
    try {
      validatedCategory = validateCategoryName(trimmed);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
  }

  return withTx(db, async (tx) => {
    let customCategories = await loadCustomCategories(tx);
    let updated = 0;

    if (validatedCategory === null) {
      const { rows } = await tx.query<{ id: number }>(
        `UPDATE products SET category_manual = NULL WHERE id = ANY($1::bigint[]) RETURNING id`,
        [uniqueIds],
      );
      const affectedIds = rows.map((r) => r.id);
      if (affectedIds.length > 0) {
        await recomputeProductCategories(tx, affectedIds);
      }
      updated = affectedIds.length;
    } else {
      const { rowCount } = await tx.query(
        `UPDATE products
         SET category_manual = $2,
             category = $2,
             category_source = 'manual'
         WHERE id = ANY($1::bigint[])`,
        [uniqueIds, validatedCategory],
      );
      updated = rowCount ?? 0;

      if (!STANDARD_SET.has(validatedCategory) && !customCategories.includes(validatedCategory)) {
        customCategories = await saveCustomCategories(tx, [...customCategories, validatedCategory]);
      }
    }

    return {
      ok: true,
      updated,
      category: validatedCategory,
      allCategories: buildAllCategories(customCategories),
      customCategories,
    };
  });
}

/** Manage custom categories: add | rename | delete. */
export async function manageCustomCategories(db: Db, req: ManageCategoryRequest): Promise<ManageCategoryResponse> {
  return withTx(db, async (tx) => {
    let custom = await loadCustomCategories(tx);

    if (req.action === 'add') {
      let name: string;
      try {
        name = validateCategoryName(req.name ?? '');
      } catch (err) {
        throw badRequest((err as Error).message);
      }
      if (STANDARD_SET.has(name)) throw badRequest(`「${name}」已是系统内置分类`);
      if (custom.includes(name)) throw badRequest(`自定义分类「${name}」已存在`);
      custom = await saveCustomCategories(tx, [...custom, name]);
      return {
        ok: true,
        allCategories: buildAllCategories(custom),
        customCategories: custom,
      };
    }

    if (req.action === 'rename') {
      let oldName: string;
      let newName: string;
      try {
        oldName = validateCategoryName(req.oldName ?? req.name ?? '');
        newName = validateCategoryName(req.newName ?? '');
      } catch (err) {
        throw badRequest((err as Error).message);
      }
      if (STANDARD_SET.has(oldName)) throw badRequest(`内置分类「${oldName}」不可重命名`);
      if (!custom.includes(oldName)) throw badRequest(`自定义分类「${oldName}」不存在`);
      if (oldName === newName) {
        return {
          ok: true,
          allCategories: buildAllCategories(custom),
          customCategories: custom,
        };
      }
      if (STANDARD_SET.has(newName) || custom.includes(newName)) {
        throw badRequest(`目标分类「${newName}」已存在`);
      }

      custom = await saveCustomCategories(
        tx,
        custom.map((c) => (c === oldName ? newName : c)),
      );
      await tx.query(
        `UPDATE products
         SET category_manual = CASE WHEN category_manual = $1 THEN $2 ELSE category_manual END,
             category = CASE WHEN category = $1 THEN $2 ELSE category END
         WHERE category_manual = $1 OR category = $1`,
        [oldName, newName],
      );
      return {
        ok: true,
        allCategories: buildAllCategories(custom),
        customCategories: custom,
      };
    }

    // action === 'delete'
    let name: string;
    try {
      name = validateCategoryName(req.name ?? '');
    } catch (err) {
      throw badRequest((err as Error).message);
    }
    if (STANDARD_SET.has(name)) throw badRequest(`内置分类「${name}」不可删除`);
    if (!custom.includes(name)) throw badRequest(`自定义分类「${name}」不存在`);

    custom = await saveCustomCategories(
      tx,
      custom.filter((c) => c !== name),
    );
    const { rows } = await tx.query<{ id: number }>(
      `UPDATE products
       SET category_manual = NULL
       WHERE category_manual = $1 OR category = $1
       RETURNING id`,
      [name],
    );
    if (rows.length > 0) {
      await recomputeProductCategories(
        tx,
        rows.map((r) => r.id),
      );
    }

    return {
      ok: true,
      allCategories: buildAllCategories(custom),
      customCategories: custom,
    };
  });
}
