import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { McpWorkbenchStatus } from '@radar/contracts';
import { bindSelectionRadarToLocalCodex, detectLocalCodex, isCodexMcpBound } from '../ai/codexAgent';
import type { Config } from '../config';
import type { Db } from '../db';
import { invokeRadarMcpTool, listToolDescriptors, toMcpProtocolTools } from './registry';
import {
  ensureUserMcpToken,
  maskMcpToken,
  recordEphemeralToolCall,
  resolveMcpActorByToken,
  rotateUserMcpToken,
} from './tokens';
import { MCP_PACK_LABELS, type McpActor, type McpToolPackId } from './types';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05', '2025-06-18'];

function summarizeJson(val: unknown, maxLen = 160): string {
  try {
    const s = JSON.stringify(val);
    if (!s || s === '{}') return '';
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
  } catch {
    return '';
  }
}

async function handleSingleRpc(
  rpc: JsonRpcRequest,
  actor: McpActor,
  ephemeralToken: string | null,
  deps: { db: Db; config: Config },
): Promise<Record<string, unknown> | null> {
  const method = String(rpc?.method ?? '');
  const hasId = rpc && 'id' in rpc && rpc.id !== undefined;

  // JSON-RPC Notification（无 id）：如 notifications/initialized
  if (!hasId || method.startsWith('notifications/')) {
    return null;
  }

  const id = rpc.id ?? null;

  if (method === 'initialize') {
    const clientVer = String(rpc.params?.protocolVersion ?? '');
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer) ? clientVer : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'selection-radar-mcp',
          version: '3.0.0',
        },
        instructions:
          'Selection Radar 跨境电商选品工作台 MCP 服务：提供四大平台（Temu / Walmart / eBay / 美客多）精准商品筛选、单品历史趋势、竞品店铺透视、1688汇率毛利精算及目标任务快速创建能力。引用商品时请保留 #ID 编号。',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: toMcpProtocolTools(actor.role),
      },
    };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  if (method === 'tools/call') {
    const toolName = String(rpc.params?.name ?? '').trim();
    const rawArgs = rpc.params?.arguments ?? {};
    const execRes = await invokeRadarMcpTool(toolName, rawArgs, {
      db: deps.db,
      user: actor,
      timeZone: deps.config.timeZone,
    });

    if (ephemeralToken) {
      recordEphemeralToolCall(ephemeralToken, {
        name: toolName,
        pack: execRes.pack ? MCP_PACK_LABELS[execRes.pack as McpToolPackId] ?? execRes.pack : null,
        status: execRes.ok ? 'ok' : 'error',
        argsSummary: summarizeJson(rawArgs, 140),
        resultSummary: summarizeJson(execRes.data, 180),
        durationMs: execRes.durationMs,
      });
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify(execRes.data, null, 2),
          },
        ],
        isError: !execRes.ok,
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

function extractMcpTokenFromReq(req: FastifyRequest): string | null {
  const params = req.params as { token?: string } | undefined;
  if (params?.token) return params.token;
  const query = req.query as { token?: string } | undefined;
  if (query?.token) return query.token;
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const custom = req.headers['x-mcp-token'];
  if (typeof custom === 'string' && custom.trim()) return custom.trim();
  return null;
}

export async function registerMcpModule(
  app: FastifyInstance,
  deps: { db: Db; config: Config; requireUser: (req: FastifyRequest, reply: FastifyReply) => Promise<void> },
): Promise<void> {
  const handlePostMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const rawToken = extractMcpTokenFromReq(req);
    const resolved = await resolveMcpActorByToken(deps.db, rawToken);
    if (!resolved) {
      return reply.status(401).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: '无效或已过期的 MCP 接入令牌' },
      });
    }

    const sessionHeader = (req.headers['mcp-session-id'] as string | undefined) || randomUUID();
    reply.header('Mcp-Session-Id', sessionHeader);

    const body = req.body;
    if (Array.isArray(body)) {
      const responses = (
        await Promise.all(body.map((item) => handleSingleRpc(item as JsonRpcRequest, resolved.actor, resolved.ephemeralToken, deps)))
      ).filter((r): r is Record<string, unknown> => r !== null);
      if (responses.length === 0) {
        return reply.status(202).send();
      }
      return reply.header('Content-Type', 'application/json; charset=utf-8').send(responses);
    }

    if (!body || typeof body !== 'object') {
      return reply.status(400).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Invalid JSON-RPC payload' },
      });
    }

    const single = await handleSingleRpc(body as JsonRpcRequest, resolved.actor, resolved.ephemeralToken, deps);
    if (single === null) {
      return reply.status(202).send();
    }
    return reply.header('Content-Type', 'application/json; charset=utf-8').send(single);
  };

  // Streamable HTTP MCP 规范要求：GET 返回 405（当无需独立下行 SSE 推送流时）或探活说明，DELETE 关闭会话返回 200
  const handleGetMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    const accept = String(req.headers.accept ?? '');
    if (accept.includes('text/event-stream')) {
      return reply.status(405).header('Allow', 'POST, DELETE').send({ error: 'SSE stream not required; use POST JSON-RPC' });
    }
    return {
      name: 'selection-radar-mcp',
      protocol: 'MCP Streamable HTTP (2025-03-26)',
      status: 'ok',
    };
  };

  const handleDeleteMcp = async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.status(200).send({ ok: true });
  };

  app.post('/api/mcp', handlePostMcp);
  app.post('/api/mcp/:token', handlePostMcp);
  app.get('/api/mcp', handleGetMcp);
  app.get('/api/mcp/:token', handleGetMcp);
  app.delete('/api/mcp', handleDeleteMcp);
  app.delete('/api/mcp/:token', handleDeleteMcp);

  // ==================================================================== 登录态工作台管理接口
  await app.register(async (r) => {
    r.addHook('preHandler', deps.requireUser);

    r.get('/api/mcp/workbench', async (req): Promise<McpWorkbenchStatus> => {
      const user = req.user!;
      const [token, codexInfo, bound] = await Promise.all([
        ensureUserMcpToken(deps.db, user.id),
        detectLocalCodex(),
        isCodexMcpBound(),
      ]);
      const proto = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0] : 'http';
      const host = req.headers.host || `127.0.0.1:${deps.config.port}`;
      const mcpEndpointUrl = `${proto}://${host}/api/mcp/${token}`;
      return {
        codexAvailable: codexInfo.available,
        codexVersion: codexInfo.version,
        codexMcpBound: bound,
        mcpEndpointUrl,
        codexAddCommand: `codex mcp add selection_radar --url "${mcpEndpointUrl}"`,
        tokenMasked: maskMcpToken(token),
        tools: listToolDescriptors(user.role),
      };
    });

    r.post('/api/mcp/workbench/rotate-token', async (req): Promise<McpWorkbenchStatus> => {
      const user = req.user!;
      const [token, codexInfo, bound] = await Promise.all([
        rotateUserMcpToken(deps.db, user.id),
        detectLocalCodex(),
        isCodexMcpBound(),
      ]);
      const proto = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0] : 'http';
      const host = req.headers.host || `127.0.0.1:${deps.config.port}`;
      const mcpEndpointUrl = `${proto}://${host}/api/mcp/${token}`;
      return {
        codexAvailable: codexInfo.available,
        codexVersion: codexInfo.version,
        codexMcpBound: bound,
        mcpEndpointUrl,
        codexAddCommand: `codex mcp add selection_radar --url "${mcpEndpointUrl}"`,
        tokenMasked: maskMcpToken(token),
        tools: listToolDescriptors(user.role),
      };
    });

    r.post('/api/mcp/workbench/bind-codex', async (req) => {
      const user = req.user!;
      if (user.role !== 'admin') {
        return { ok: false, message: '仅管理员可执行本机全局 Codex 挂载' };
      }
      const token = await ensureUserMcpToken(deps.db, user.id);
      const mcpEndpointUrl = `http://127.0.0.1:${deps.config.port}/api/mcp/${token}`;
      return bindSelectionRadarToLocalCodex(mcpEndpointUrl);
    });
  });
}
