import type { AiConfigResponse, AiConfigUpdate, AiTestRequest, WebSearchPluginId } from '@radar/contracts';
import type { Queryable } from '../db';
import { badRequest } from '../http';

export interface StoredAiConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  embeddingModel: string;
  searchPlugin: WebSearchPluginId;
  searchApiKey: string;
  customSearchJson: string;
  cacheDays: number;
}

const AI_SETTINGS_KEY = 'ai_config';

export function maskSecret(raw: string | undefined | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 5)}***${s.slice(-3)}`;
}

export function normalizeBaseUrl(raw: string): string {
  let u = raw.trim().replace(/\/+$/, '');
  if (!u) return 'https://api.openai.com/v1';
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  // 若用户填到 /chat/completions，自动截回到 /v1 基路径
  u = u.replace(/\/chat\/completions$/i, '');
  return u;
}

function defaultStoredConfig(): StoredAiConfig {
  return {
    enabled: Boolean(process.env.OPENAI_API_KEY),
    baseUrl: normalizeBaseUrl(process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
    apiKey: (process.env.OPENAI_API_KEY || '').trim(),
    model: (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
    embeddingModel: (process.env.OPENAI_EMBEDDING_MODEL || '').trim(),
    searchPlugin: 'auto_detect',
    searchApiKey: (process.env.TAVILY_API_KEY || '').trim(),
    customSearchJson: '',
    cacheDays: 7,
  };
}

export async function loadAiConfig(db: Queryable): Promise<StoredAiConfig> {
  const base = defaultStoredConfig();
  const { rows } = await db.query<{ value: Partial<StoredAiConfig> }>('SELECT value FROM settings WHERE key = $1', [AI_SETTINGS_KEY]);
  if (!rows[0]?.value) return base;
  const v = rows[0].value;
  return {
    enabled: v.enabled ?? base.enabled,
    baseUrl: normalizeBaseUrl(v.baseUrl || base.baseUrl),
    apiKey: typeof v.apiKey === 'string' ? v.apiKey : base.apiKey,
    model: (v.model || base.model).trim(),
    embeddingModel: (v.embeddingModel ?? base.embeddingModel).trim(),
    searchPlugin: v.searchPlugin || base.searchPlugin,
    searchApiKey: typeof v.searchApiKey === 'string' ? v.searchApiKey : base.searchApiKey,
    customSearchJson: (v.customSearchJson ?? '').trim(),
    cacheDays: Number(v.cacheDays) > 0 ? Number(v.cacheDays) : 7,
  };
}

export function toPublicAiConfig(cfg: StoredAiConfig): AiConfigResponse {
  return {
    enabled: cfg.enabled && Boolean(cfg.apiKey),
    baseUrl: cfg.baseUrl,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskSecret(cfg.apiKey),
    model: cfg.model,
    embeddingModel: cfg.embeddingModel,
    searchPlugin: cfg.searchPlugin,
    hasSearchApiKey: Boolean(cfg.searchApiKey),
    searchApiKeyMasked: maskSecret(cfg.searchApiKey),
    customSearchJson: cfg.customSearchJson,
    cacheDays: cfg.cacheDays,
  };
}

export async function saveAiConfig(db: Queryable, input: AiConfigUpdate): Promise<AiConfigResponse> {
  const prev = await loadAiConfig(db);
  if (input.customSearchJson?.trim()) {
    try {
      const parsed = JSON.parse(input.customSearchJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not object');
      }
    } catch {
      throw badRequest('自定义联网参数必须是合法的 JSON 对象，例如 {"enable_internet": true}');
    }
  }

  const next: StoredAiConfig = {
    enabled: input.enabled ?? true,
    baseUrl: normalizeBaseUrl(input.baseUrl),
    apiKey: input.clearApiKey ? '' : input.apiKey?.trim() ? input.apiKey.trim() : prev.apiKey,
    model: input.model.trim(),
    embeddingModel: (input.embeddingModel ?? '').trim(),
    searchPlugin: input.searchPlugin ?? 'auto_detect',
    searchApiKey: input.clearSearchApiKey ? '' : input.searchApiKey?.trim() ? input.searchApiKey.trim() : prev.searchApiKey,
    customSearchJson: (input.customSearchJson ?? '').trim(),
    cacheDays: input.cacheDays ?? 7,
  };

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [AI_SETTINGS_KEY, JSON.stringify(next)],
  );
  return toPublicAiConfig(next);
}

export async function resolveRuntimeAiConfig(db: Queryable, override?: AiTestRequest): Promise<StoredAiConfig> {
  const saved = await loadAiConfig(db);
  const merged: StoredAiConfig = {
    enabled: override?.enabled ?? saved.enabled,
    baseUrl: override?.baseUrl ? normalizeBaseUrl(override.baseUrl) : saved.baseUrl,
    apiKey: override?.apiKey?.trim() ? override.apiKey.trim() : saved.apiKey,
    model: override?.model?.trim() ? override.model.trim() : saved.model,
    embeddingModel: override?.embeddingModel !== undefined ? override.embeddingModel.trim() : saved.embeddingModel,
    searchPlugin: override?.searchPlugin ?? saved.searchPlugin,
    searchApiKey: override?.searchApiKey?.trim() ? override.searchApiKey.trim() : saved.searchApiKey,
    customSearchJson: override?.customSearchJson !== undefined ? override.customSearchJson.trim() : saved.customSearchJson,
    cacheDays: override?.cacheDays ?? saved.cacheDays,
  };
  if (!merged.apiKey) {
    throw badRequest('尚未配置 AI 接口密钥（API Key），请先前往「设置 → AI 与联网插件」填写 OpenAI 兼容接口信息');
  }
  return merged;
}
