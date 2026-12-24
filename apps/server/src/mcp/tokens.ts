import { createHash, randomBytes } from 'node:crypto';
import type { AiToolCallRecord } from '@radar/contracts';
import type { Db, Queryable } from '../db';
import type { McpActor } from './types';

interface EphemeralMcpGrant {
  actor: McpActor;
  expiresAt: number;
  recordedCalls: AiToolCallRecord[];
}

const ephemeralGrants = new Map<string, EphemeralMcpGrant>();

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function maskMcpToken(token: string): string {
  if (token.length <= 12) return `${token.slice(0, 4)}***`;
  return `${token.slice(0, 9)}***${token.slice(-4)}`;
}

/**
 * 为一次工作台内的本地 Codex 执行签发短期隔离令牌（10 分钟有效），
 * 同时在服务端精确采集该次执行过程中调用过的每一个 MCP 工具与耗时。
 */
export function mintEphemeralMcpToken(actor: McpActor, ttlMs = 10 * 60_000): {
  token: string;
  getRecordedCalls: () => AiToolCallRecord[];
  revoke: () => void;
} {
  const now = Date.now();
  for (const [k, v] of ephemeralGrants) {
    if (v.expiresAt <= now) ephemeralGrants.delete(k);
  }
  const token = `rmcp_run_${randomBytes(18).toString('hex')}`;
  const grant: EphemeralMcpGrant = {
    actor,
    expiresAt: now + ttlMs,
    recordedCalls: [],
  };
  ephemeralGrants.set(token, grant);
  return {
    token,
    getRecordedCalls: () => [...grant.recordedCalls],
    revoke: () => {
      ephemeralGrants.delete(token);
    },
  };
}

export function recordEphemeralToolCall(token: string, record: AiToolCallRecord): void {
  const g = ephemeralGrants.get(token);
  if (g && g.expiresAt > Date.now()) {
    g.recordedCalls.push(record);
  }
}

export async function ensureUserMcpToken(db: Db, userId: number): Promise<string> {
  const existing = await db.query<{ token_plain: string }>(
    'SELECT token_plain FROM mcp_tokens WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
    [userId],
  );
  if (existing.rows[0]?.token_plain) {
    return existing.rows[0].token_plain;
  }
  return rotateUserMcpToken(db, userId);
}

export async function rotateUserMcpToken(db: Db, userId: number): Promise<string> {
  const token = `rmcp_${randomBytes(20).toString('hex')}`;
  const hash = sha256Hex(token);
  const prefix = token.slice(0, 10);
  await db.query('DELETE FROM mcp_tokens WHERE user_id = $1', [userId]);
  await db.query(
    `INSERT INTO mcp_tokens (user_id, label, token_prefix, token_hash, token_plain)
     VALUES ($1, '选品工作台 MCP 接入密钥', $2, $3, $4)`,
    [userId, prefix, hash, token],
  );
  return token;
}

export async function resolveMcpActorByToken(db: Queryable, rawToken: string | null | undefined): Promise<{
  actor: McpActor;
  ephemeralToken: string | null;
} | null> {
  const tok = (rawToken ?? '').trim();
  if (!tok) return null;

  const eph = ephemeralGrants.get(tok);
  if (eph) {
    if (eph.expiresAt <= Date.now()) {
      ephemeralGrants.delete(tok);
      return null;
    }
    return { actor: eph.actor, ephemeralToken: tok };
  }

  const hash = sha256Hex(tok);
  const { rows } = await db.query<{
    token_id: number;
    user_id: number;
    username: string;
    role: 'admin' | 'user';
    enabled: boolean;
  }>(
    `SELECT mt.id AS token_id, u.id AS user_id, u.username, u.role, u.enabled
     FROM mcp_tokens mt
     JOIN users u ON u.id = mt.user_id
     WHERE mt.token_hash = $1
     LIMIT 1`,
    [hash],
  );

  const row = rows[0];
  if (!row || !row.enabled) return null;

  void db.query('UPDATE mcp_tokens SET last_used_at = now() WHERE id = $1', [row.token_id]).catch(() => undefined);
  return {
    actor: {
      id: Number(row.user_id),
      username: row.username,
      role: row.role === 'admin' ? 'admin' : 'user',
    },
    ephemeralToken: null,
  };
}
