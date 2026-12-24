import type { Me, UserRole } from '@radar/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config';
import type { Db } from '../db';
import { forbidden, unauthorized } from '../http';
import { loadScraperConfig } from '../scraper/config';
import { hashPassword, randomToken, safeEqual, sha256, verifyPassword } from './crypto';

export const SESSION_COOKIE = 'sr_session';

declare module 'fastify' {
  interface FastifyRequest {
    user?: Me;
  }
}

/** 库里没有账号时，用 ADMIN_USERNAME / ADMIN_PASSWORD 创建初始管理员。 */
export async function ensureAdmin(db: Db, config: Config): Promise<'created' | 'exists' | 'missing_password'> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
  if (rows[0]!.n > 0) return 'exists';
  if (!config.adminPassword) return 'missing_password';
  await db.query(
    `INSERT INTO users (username, display_name, role, enabled, password_hash)
     VALUES ($1, '系统管理员', 'admin', TRUE, $2)`,
    [config.adminUsername, await hashPassword(config.adminPassword)],
  );
  return 'created';
}

export async function login(
  db: Db,
  username: string,
  password: string,
  sessionDays: number,
): Promise<{ token: string; expiresAt: Date; me: Me } | null> {
  const { rows } = await db.query<{
    id: number;
    username: string;
    display_name: string | null;
    role: UserRole;
    enabled: boolean;
    password_hash: string;
  }>('SELECT id, username, display_name, role, enabled, password_hash FROM users WHERE username = $1', [username.trim()]);
  const user = rows[0];
  const ok = user ? await verifyPassword(password, user.password_hash) : (await verifyPassword(password, DUMMY_HASH), false);
  if (!user || !ok) return null;
  if (!user.enabled) throw forbidden('该账号已被管理员停用');

  const token = randomToken();
  const expiresAt = new Date(Date.now() + sessionDays * 86_400_000);
  await db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [sha256(token), user.id, expiresAt]);
  await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  return {
    token,
    expiresAt,
    me: {
      id: Number(user.id),
      username: user.username,
      displayName: user.display_name ?? null,
      role: user.role,
    },
  };
}

const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export async function logout(db: Db, token: string | undefined): Promise<void> {
  if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export async function changePassword(db: Db, userId: number, current: string, next: string): Promise<boolean> {
  const { rows } = await db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) return false;
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await hashPassword(next)]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  return true;
}

export function makeUserGuard(db: Db) {
  return async (req: FastifyRequest) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) throw unauthorized();
    const { rows } = await db.query<{
      id: number;
      username: string;
      display_name: string | null;
      role: UserRole;
    }>(
      `UPDATE sessions s SET last_seen_at = now()
       FROM users u
       WHERE s.token_hash = $1 AND s.expires_at > now() AND u.id = s.user_id AND u.enabled = TRUE
       RETURNING u.id, u.username, u.display_name, u.role`,
      [sha256(token)],
    );
    if (!rows[0]) throw unauthorized('登录已过期或账号已停用，请重新登录');
    req.user = {
      id: Number(rows[0].id),
      username: rows[0].username,
      displayName: rows[0].display_name ?? null,
      role: rows[0].role,
    };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      const rawHost = Array.isArray(req.headers['x-forwarded-host'])
        ? req.headers['x-forwarded-host'][0]
        : (req.headers['x-forwarded-host'] ?? req.headers.host);
      const host = rawHost ? String(rawHost).split(',')[0]?.trim().toLowerCase() : '';
      if (origin && host) {
        let originHost = '';
        try {
          originHost = new URL(origin).host.toLowerCase();
        } catch {
          /* invalid origin */
        }
        if (originHost !== host) throw forbidden('跨站请求被拒绝');
      }
      if (req.headers['x-radar-client'] !== 'web') throw forbidden('缺少客户端标记');
    }
  };
}

export function makeAdminGuard(db: Db) {
  const requireUser = makeUserGuard(db);
  return async (req: FastifyRequest) => {
    await requireUser(req);
    if (req.user?.role !== 'admin') {
      throw forbidden('当前账号为普通用户，无权访问系统管理或采集配置接口');
    }
  };
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * 远程专用采集机（Worker ↔ 云端主库 Hub）通信守卫：
 * 1) 校验 Authorization: Bearer srw_...（兼容存量 srr_...）或 X-Worker-Token；
 * 2) 本机直连（127.0.0.1 且未开启反向代理）：带 X-Radar-Client: worker 头放行；
 * 3) 会话兜底仅允许已启用管理员。
 */
export function makeWorkerGuard(db: Db, config: Config) {
  return async (req: FastifyRequest) => {
    const auth = req.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const workerHeader = String(req.headers['x-worker-token'] ?? req.headers['x-radar-token'] ?? '').trim();
    const key = bearer || workerHeader;

    if (key && (key.startsWith('srw_') || key.startsWith('srr_'))) {
      const scraperCfg = await loadScraperConfig(db);
      if (scraperCfg.hubWorkerToken && safeEqual(key, scraperCfg.hubWorkerToken)) {
        return;
      }
      throw unauthorized('远程采集机通信密钥无效或已轮换');
    }

    const clientHeader = String(req.headers['x-radar-client'] ?? '');
    if (!['worker', 'web'].includes(clientHeader)) {
      throw unauthorized('缺少远程采集机通信密钥（Authorization: Bearer srw_...）');
    }

    if (!config.trustProxy && isLoopbackAddress(req.socket?.remoteAddress) && clientHeader === 'worker') {
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
        throw forbidden('跨站请求被拒绝');
      }
      return;
    }

    const sessionToken = req.cookies[SESSION_COOKIE];
    if (sessionToken) {
      const { rows } = await db.query<{
        id: number;
        username: string;
        display_name: string | null;
        role: UserRole;
      }>(
        `UPDATE sessions s SET last_seen_at = now()
         FROM users u
         WHERE s.token_hash = $1 AND s.expires_at > now() AND u.id = s.user_id AND u.enabled = TRUE
         RETURNING u.id, u.username, u.display_name, u.role`,
        [sha256(sessionToken)],
      );
      if (rows[0]) {
        if (rows[0].role !== 'admin') throw forbidden('需要管理员权限');
        req.user = {
          id: Number(rows[0].id),
          username: rows[0].username,
          displayName: rows[0].display_name ?? null,
          role: rows[0].role,
        };
        return;
      }
    }

    throw unauthorized('远程采集机连接请携带通信密钥（Bearer srw_...）');
  };
}

export function sessionCookieOptions(req: FastifyRequest, config: Config, expires?: Date) {
  const secure = config.cookieSecure === 'auto' ? req.protocol === 'https' : config.cookieSecure === 'true';
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure, expires };
}

export type Reply = FastifyReply;
