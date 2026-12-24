import type { McpToolDescriptor } from '@radar/contracts';
import { catalogPackTools } from './packs/catalogPack';
import { shopPackTools } from './packs/shopPack';
import { taskOpsPackTools } from './packs/taskOpsPack';
import { workspacePackTools } from './packs/workspacePack';
import { MCP_PACK_LABELS, type McpContext, type RadarMcpTool } from './types';

/**
 * 统一可扩展 MCP 工具注册表：
 * 后续新增任何业务能力（如 1688 寻源包、广告词包、Listing 生成包），
 * 只需在 packs/ 下新建模块并追加到此数组，即可自动同时生效于：
 *   1) 标准 Streamable HTTP MCP 服务端 (/api/mcp)
 *   2) 本地 Codex Agent 工作台
 *   3) 角色权限隔离与前端工具目录展示
 */
export const ALL_RADAR_MCP_TOOLS: readonly RadarMcpTool<any>[] = [
  ...catalogPackTools,
  ...shopPackTools,
  ...workspacePackTools,
  ...taskOpsPackTools,
];

const toolByName = new Map<string, RadarMcpTool<any>>(ALL_RADAR_MCP_TOOLS.map((t) => [t.name, t]));

export function getToolsForRole(role: 'admin' | 'user'): RadarMcpTool<any>[] {
  if (role === 'admin') return [...ALL_RADAR_MCP_TOOLS];
  return ALL_RADAR_MCP_TOOLS.filter((t) => t.access === 'user');
}

export function listToolDescriptors(role: 'admin' | 'user'): McpToolDescriptor[] {
  return getToolsForRole(role).map((t) => ({
    name: t.name,
    pack: t.pack,
    packLabel: MCP_PACK_LABELS[t.pack],
    access: t.access,
    title: t.title,
    description: t.description,
  }));
}

const MUTATING_TOOLS = new Set([
  'radar_mark_products',
  'radar_create_track',
  'radar_add_shop_monitor',
  'radar_import_hot_presets',
  'radar_run_track_now',
]);

export function toMcpProtocolTools(role: 'admin' | 'user') {
  return getToolsForRole(role).map((t) => {
    const readOnly = !MUTATING_TOOLS.has(t.name);
    return {
      name: t.name,
      title: t.title,
      description: `[${MCP_PACK_LABELS[t.pack]}] ${t.description}`,
      inputSchema: t.jsonSchema,
      annotations: {
        title: t.title,
        readOnlyHint: readOnly,
        destructiveHint: false,
        idempotentHint: readOnly,
        openWorldHint: false,
      },
    };
  });
}

export async function invokeRadarMcpTool(
  toolName: string,
  rawArgs: unknown,
  ctx: McpContext,
): Promise<{ ok: boolean; pack: string | null; data: unknown; durationMs: number }> {
  const t0 = Date.now();
  const tool = toolByName.get(toolName);
  if (!tool) {
    return {
      ok: false,
      pack: null,
      data: { error: `未知的 MCP 工具: ${toolName}` },
      durationMs: Date.now() - t0,
    };
  }

  if (tool.access === 'admin' && ctx.user.role !== 'admin') {
    return {
      ok: false,
      pack: tool.pack,
      data: { error: `权限不足：工具 ${toolName} 仅限管理员调用` },
      durationMs: Date.now() - t0,
    };
  }

  const parsed = tool.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      pack: tool.pack,
      data: {
        error: '工具参数校验未通过',
        issues: parsed.error.issues.map((i: { path: (string | number)[]; message: string }) => `${i.path.join('.') || 'root'}: ${i.message}`),
      },
      durationMs: Date.now() - t0,
    };
  }

  try {
    const out = await tool.execute(parsed.data, ctx);
    const isErrObj = Boolean(out && typeof out === 'object' && 'error' in (out as Record<string, unknown>) && (out as any).error);
    return {
      ok: !isErrObj,
      pack: tool.pack,
      data: out,
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      ok: false,
      pack: tool.pack,
      data: { error: (err as Error).message },
      durationMs: Date.now() - t0,
    };
  }
}
