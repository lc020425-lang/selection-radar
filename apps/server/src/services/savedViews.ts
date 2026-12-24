import type { SavedView, SavedViewCreateInput, SavedViewFilters, SavedViewListResponse } from '@radar/contracts';
import { savedViewCreateSchema, savedViewFiltersSchema } from '@radar/contracts';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest } from '../http';

export const MAX_SAVED_VIEWS_PER_USER = 30;

interface SavedViewRow {
  id: number | string;
  name: string;
  filters: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapSavedView(r: SavedViewRow): SavedView {
  const parsed = savedViewFiltersSchema.safeParse(r.filters ?? {});
  const filters: SavedViewFilters = parsed.success ? parsed.data : {};
  return {
    id: Number(r.id),
    name: String(r.name),
    filters,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function listSavedViews(db: Queryable, userId: number): Promise<SavedViewListResponse> {
  const { rows } = await db.query<SavedViewRow>(
    `SELECT id, name, filters, created_at, updated_at
     FROM user_saved_views
     WHERE user_id = $1
     ORDER BY updated_at DESC, id DESC`,
    [userId],
  );
  return {
    items: rows.map(mapSavedView),
  };
}

export async function upsertSavedView(db: Db, userId: number, raw: SavedViewCreateInput): Promise<SavedView> {
  const parsed = savedViewCreateSchema.safeParse(raw);
  if (!parsed.success) {
    throw badRequest(parsed.error.issues.map((i) => i.message).join('; '));
  }
  const { name, filters } = parsed.data;

  return withTx(db, async (tx) => {
    const existing = await tx.query<{ id: number }>(
      `SELECT id FROM user_saved_views WHERE user_id = $1 AND name = $2`,
      [userId, name],
    );
    if (existing.rows.length === 0) {
      const cnt = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM user_saved_views WHERE user_id = $1`,
        [userId],
      );
      if ((cnt.rows[0]?.n ?? 0) >= MAX_SAVED_VIEWS_PER_USER) {
        throw badRequest(`最多可保存 ${MAX_SAVED_VIEWS_PER_USER} 个选品视图，请先删除旧视图后再新建`);
      }
    }

    const { rows } = await tx.query<SavedViewRow>(
      `INSERT INTO user_saved_views (user_id, name, filters, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, now(), now())
       ON CONFLICT (user_id, name) DO UPDATE
         SET filters = EXCLUDED.filters,
             updated_at = now()
       RETURNING id, name, filters, created_at, updated_at`,
      [userId, name, JSON.stringify(filters)],
    );
    return mapSavedView(rows[0]!);
  });
}

export async function deleteSavedView(db: Queryable, userId: number, id: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM user_saved_views WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return (rowCount ?? 0) > 0;
}
