import type { UserCreateInput, UserRole, UserRow, UserUpdateInput } from '@radar/contracts';
import { userCreateSchema, userUpdateSchema } from '@radar/contracts';
import { hashPassword } from '../auth/crypto';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest, conflict, notFound } from '../http';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const USER_SELECT = `
  SELECT u.id, u.username, u.display_name, u.role, u.enabled, u.last_login_at, u.created_at,
    (SELECT count(*)::int FROM product_notes pn
      WHERE pn.user_id = u.id
        AND (pn.watch IS NOT NULL OR pn.note IS NOT NULL OR cardinality(pn.tags) > 0 OR pn.supply_cost_cny IS NOT NULL)) AS notes_count
  FROM users u`;

function mapUser(r: Row): UserRow {
  return {
    id: Number(r.id),
    username: String(r.username),
    displayName: r.display_name ?? null,
    role: r.role as UserRole,
    enabled: Boolean(r.enabled),
    notesCount: Number(r.notes_count ?? 0),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export async function listUsers(db: Queryable): Promise<UserRow[]> {
  const { rows } = await db.query<Row>(`${USER_SELECT} ORDER BY (u.role = 'admin') DESC, u.id ASC`);
  return rows.map(mapUser);
}

export async function getUserById(db: Queryable, id: number): Promise<UserRow | null> {
  const { rows } = await db.query<Row>(`${USER_SELECT} WHERE u.id = $1`, [id]);
  return rows[0] ? mapUser(rows[0]) : null;
}

export async function createUser(db: Db, raw: UserCreateInput): Promise<UserRow> {
  const input = userCreateSchema.parse(raw);
  const pwHash = await hashPassword(input.password);
  try {
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO users (username, display_name, role, enabled, password_hash)
       VALUES ($1, $2, $3, TRUE, $4)
       RETURNING id`,
      [input.username.trim(), input.displayName?.trim() || null, input.role, pwHash],
    );
    return (await getUserById(db, Number(rows[0]!.id)))!;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw conflict(`用户名「${input.username}」已存在`);
    }
    throw err;
  }
}

export async function updateUser(db: Db, id: number, raw: UserUpdateInput, actorUserId: number): Promise<UserRow> {
  const input = userUpdateSchema.parse(raw);

  if (id === actorUserId) {
    if (input.enabled === false) throw badRequest('不能停用当前自己正在登录的管理员账号');
    if (input.role && input.role !== 'admin') throw badRequest('不能将当前自己正在登录的账号降为普通用户');
  }

  const nextPasswordHash = input.newPassword !== undefined ? await hashPassword(input.newPassword) : undefined;

  return withTx(db, async (tx) => {
    const lockedTarget = await tx.query<{ id: number; role: UserRole; enabled: boolean }>(
      'SELECT id, role, enabled FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    const cur = lockedTarget.rows[0];
    if (!cur) throw notFound('账号不存在');

    // 在事务锁内保护最后一个启用的管理员不被并发降级或停用
    if (cur.role === 'admin' && (input.role === 'user' || input.enabled === false)) {
      const { rows: adminRows } = await tx.query<{ id: number }>(
        `SELECT id FROM users WHERE role = 'admin' AND enabled = TRUE FOR UPDATE`,
      );
      const remainingAdmins = adminRows.filter((r) => Number(r.id) !== id);
      if (remainingAdmins.length === 0) {
        throw badRequest('系统必须至少保留一个启用状态的管理员账号');
      }
    }

    const sets: string[] = [];
    const params: unknown[] = [id];

    if (input.displayName !== undefined) {
      params.push(input.displayName?.trim() || null);
      sets.push(`display_name = $${params.length}`);
    }
    if (input.role !== undefined) {
      params.push(input.role);
      sets.push(`role = $${params.length}`);
    }
    if (input.enabled !== undefined) {
      params.push(input.enabled);
      sets.push(`enabled = $${params.length}`);
    }
    if (nextPasswordHash !== undefined) {
      params.push(nextPasswordHash);
      sets.push(`password_hash = $${params.length}`);
    }

    if (sets.length > 0) {
      await tx.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);
    }
    if (input.enabled === false || nextPasswordHash !== undefined) {
      await tx.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    }
    return (await getUserById(tx, id))!;
  });
}

export async function deleteUser(db: Db, id: number, actorUserId: number): Promise<boolean> {
  if (id === actorUserId) throw badRequest('不能删除当前自己正在登录的管理员账号');

  return withTx(db, async (tx) => {
    const lockedTarget = await tx.query<{ id: number; role: UserRole }>(
      'SELECT id, role FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    const cur = lockedTarget.rows[0];
    if (!cur) return false;

    if (cur.role === 'admin') {
      const { rows: adminRows } = await tx.query<{ id: number }>(
        `SELECT id FROM users WHERE role = 'admin' AND enabled = TRUE FOR UPDATE`,
      );
      const remainingAdmins = adminRows.filter((r) => Number(r.id) !== id);
      if (remainingAdmins.length === 0) {
        throw badRequest('不能删除系统唯一的管理员账号');
      }
    }
    await tx.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    const { rowCount } = await tx.query('DELETE FROM users WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  });
}
