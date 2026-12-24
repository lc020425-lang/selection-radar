import type { z } from 'zod';
import type { McpToolDescriptor } from '@radar/contracts';
import type { Db } from '../db';

export type McpToolPackId = McpToolDescriptor['pack'];

export const MCP_PACK_LABELS: Record<McpToolPackId, string> = {
  catalog: '精准选品检索',
  shops: '竞品店铺透视',
  workspace: '毛利与工作台笔记',
  tasks: '快速上任务与采集控制',
};

export interface McpActor {
  id: number;
  username: string;
  role: 'admin' | 'user';
}

export interface McpContext {
  db: Db;
  user: McpActor;
  timeZone: string;
}

export interface RadarMcpTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  title: string;
  pack: McpToolPackId;
  access: 'user' | 'admin';
  description: string;
  inputSchema: TSchema;
  jsonSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  execute: (input: z.infer<TSchema>, ctx: McpContext) => Promise<unknown>;
}

export function defineRadarTool<TSchema extends z.ZodTypeAny>(def: RadarMcpTool<TSchema>): RadarMcpTool<TSchema> {
  return def;
}
