import type { AiCitation, WebSearchPluginId } from '@radar/contracts';
import { badRequest } from '../http';
import type { StoredAiConfig } from './config';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: unknown[];
}

export interface LlmCallOptions {
  messages: ChatMessage[];
  enableWebSearch: boolean;
  /** 用于 Tavily 等外挂搜索插件的精确检索词列表 */
  searchQueries?: string[];
  temperature?: number;
  timeoutMs?: number;
}

export interface LlmCallResult {
  content: string;
  citations: AiCitation[];
  resolvedPlugin: string;
  model: string;
}

function safeDomain(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return null;
  }
}

function dedupeCitations(items: AiCitation[]): AiCitation[] {
  const seen = new Set<string>();
  const out: AiCitation[] = [];
  for (const item of items) {
    const url = (item.url || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const domain = item.domain || safeDomain(url);
    out.push({
      title: (item.title || domain || url).trim().slice(0, 200),
      url,
      snippet: item.snippet ? String(item.snippet).trim().slice(0, 300) : null,
      domain,
    });
  }
  return out.slice(0, 16);
}

/** 从各家兼容接口异构响应体（OpenAI annotations、Perplexity citations、千问 search_info、智谱 web_search、Gemini groundingMetadata 及正文链接）统一提取网页来源。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractAllCitations(rawResp: any, content: string): AiCitation[] {
  const list: AiCitation[] = [];
  const choice = rawResp?.choices?.[0];
  const msg = choice?.message;

  // 1) OpenAI / OpenRouter: message.annotations[].url_citation
  if (Array.isArray(msg?.annotations)) {
    for (const a of msg.annotations) {
      const uc = a?.url_citation ?? a;
      if (uc?.url) {
        list.push({ title: uc.title || '', url: uc.url, snippet: uc.content || null });
      }
    }
  }

  // 2) Perplexity / Sonar / 部分聚合网关: rawResp.citations (string[] | object[]) & rawResp.search_results
  if (Array.isArray(rawResp?.search_results)) {
    for (const s of rawResp.search_results) {
      if (s?.url) list.push({ title: s.title || '', url: s.url, snippet: s.snippet || null });
    }
  }
  if (Array.isArray(rawResp?.citations)) {
    for (const c of rawResp.citations) {
      if (typeof c === 'string') list.push({ title: '', url: c });
      else if (c?.url) list.push({ title: c.title || '', url: c.url, snippet: c.snippet || null });
    }
  }

  // 3) 阿里百炼 / 通义千问: rawResp.search_info.search_results
  const qwenResults = rawResp?.search_info?.search_results;
  if (Array.isArray(qwenResults)) {
    for (const r of qwenResults) {
      if (r?.url) list.push({ title: r.title || r.site_name || '', url: r.url, snippet: r.snippet || null });
    }
  }

  // 4) 智谱 GLM: rawResp.web_search
  if (Array.isArray(rawResp?.web_search)) {
    for (const w of rawResp.web_search) {
      const u = w?.link || w?.url;
      if (u) list.push({ title: w.title || w.media || '', url: u, snippet: w.content || null });
    }
  }

  // 5) Gemini Grounding metadata
  const chunks =
    choice?.grounding_metadata?.grounding_chunks ??
    choice?.groundingMetadata?.groundingChunks ??
    rawResp?.groundingMetadata?.groundingChunks;
  if (Array.isArray(chunks)) {
    for (const ch of chunks) {
      const web = ch?.web;
      if (web?.uri) list.push({ title: web.title || '', url: web.uri });
    }
  }

  // 6) 正文内嵌 Markdown 链接兜底提取 [Title](https://...)
  const mdRe = /\[([^\]]{2,120})\]\((https?:\/\/[^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(content)) !== null) {
    list.push({ title: m[1]!, url: m[2]! });
  }

  return dedupeCitations(list);
}

/** 按模型名与网关地址自动决议具体的原生联网搜索插件 ID。 */
export function resolveWebSearchPlugin(cfg: StoredAiConfig, enableWebSearch: boolean): Exclude<WebSearchPluginId, 'auto_detect'> {
  if (!enableWebSearch || cfg.searchPlugin === 'none') return 'none';
  if (cfg.searchPlugin !== 'auto_detect') return cfg.searchPlugin;

  const model = cfg.model.toLowerCase();
  const host = cfg.baseUrl.toLowerCase();
  if (host.includes('openrouter.ai')) return 'openrouter_online';
  if (model.includes('sonar') || host.includes('perplexity.ai')) return 'perplexity_sonar';
  if (model.includes('gemini') || host.includes('generativelanguage.googleapis.com')) return 'gemini_google_search';
  if (model.includes('qwen') || model.includes('qwq') || host.includes('dashscope')) return 'qwen_enable_search';
  if (model.includes('kimi') || model.includes('moonshot') || host.includes('moonshot.cn')) return 'kimi_builtin_search';
  if (model.includes('glm') || host.includes('bigmodel.cn')) return 'glm_web_search';
  if (cfg.searchApiKey) return 'tavily_external';
  return 'openai_web_search';
}

function buildPluginPatch(plugin: Exclude<WebSearchPluginId, 'auto_detect'>, cfg: StoredAiConfig): Record<string, unknown> {
  switch (plugin) {
    case 'none':
    case 'perplexity_sonar':
    case 'tavily_external':
      return {};
    case 'openai_web_search':
      // 若本身已经是 *-search-preview 专属联网模型，无需额外注入字段即可自动联网
      if (cfg.model.toLowerCase().includes('search')) return {};
      return { web_search_options: { search_context_size: 'medium' } };
    case 'openrouter_online':
      return { plugins: [{ id: 'web', max_results: 6 }] };
    case 'gemini_google_search':
      return { tools: [{ google_search: {} }] };
    case 'qwen_enable_search':
      return { enable_search: true, search_options: { forced_search: true, enable_source: true } };
    case 'kimi_builtin_search':
      return { tools: [{ type: 'builtin_function', function: { name: '$web_search' } }] };
    case 'glm_web_search':
      return { tools: [{ type: 'web_search', web_search: { enable: true, search_result: true } }] };
    case 'custom_json':
      return cfg.customSearchJson ? (JSON.parse(cfg.customSearchJson) as Record<string, unknown>) : {};
  }
}

async function runTavilySearch(apiKey: string, queries: string[]): Promise<{ contextText: string; citations: AiCitation[] }> {
  if (!apiKey) {
    throw badRequest('已选择 Tavily 外挂搜索插件，但尚未填写搜索引擎 API Key');
  }
  const uniqueQueries = [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, 3);
  const allCitations: AiCitation[] = [];
  const blocks: string[] = [];

  for (const q of uniqueQueries) {
    const resp = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query: q,
        search_depth: 'basic',
        max_results: 5,
        include_answer: false,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) continue;
    const data = (await resp.json().catch(() => ({}))) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    for (const r of data.results ?? []) {
      if (!r.url) continue;
      allCitations.push({ title: r.title || '', url: r.url, snippet: r.content || null });
      blocks.push(`- [${r.title || r.url}](${r.url}): ${(r.content || '').slice(0, 280)}`);
    }
  }

  return {
    contextText: blocks.join('\n'),
    citations: dedupeCitations(allCitations),
  };
}

async function postChatCompletions(
  cfg: StoredAiConfig,
  payload: Record<string, unknown>,
  timeoutMs: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ ok: boolean; status: number; data: any; errMsg: string }> {
  const endpoint = `${cfg.baseUrl}/chat/completions`;
  let resp: Response;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw badRequest(`连接 AI 接口失败（${endpoint}）：${(err as Error).message}`);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = (await resp.json().catch(() => ({}))) as Record<string, any>;
  const errMsg = data?.error?.message || data?.message || `HTTP ${resp.status}`;
  return { ok: resp.ok, status: resp.status, data, errMsg: String(errMsg) };
}

/**
 * 统一调用 OpenAI 兼容 Chat Completions 接口，并挂载可插拔原生联网搜索插件。
 */
export async function callChatWithWebSearch(cfg: StoredAiConfig, opts: LlmCallOptions): Promise<LlmCallResult> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  let plugin = resolveWebSearchPlugin(cfg, opts.enableWebSearch);
  const messages: ChatMessage[] = opts.messages.map((m) => ({ ...m }));
  let preFetchedCitations: AiCitation[] = [];

  if (plugin === 'tavily_external' && opts.enableWebSearch) {
    const fallbackQuery = messages.filter((m) => m.role === 'user').pop()?.content.slice(0, 120) ?? '';
    const tavily = await runTavilySearch(cfg.searchApiKey, opts.searchQueries?.length ? opts.searchQueries : [fallbackQuery]);
    preFetchedCitations = tavily.citations;
    if (tavily.contextText) {
      messages.push({
        role: 'system',
        content: `以下是实时全网搜索返回的最新网页证据，请优先依据这些真实数据作答并在结论中保留来源链接：\n${tavily.contextText}`,
      });
    }
  }

  const isSearchPreviewModel = cfg.model.toLowerCase().includes('search');
  const baseBody: Record<string, unknown> = {
    model: cfg.model,
    messages,
    ...(isSearchPreviewModel ? {} : { temperature: opts.temperature ?? 0.2 }),
  };

  const patch = buildPluginPatch(plugin, cfg);
  let res = await postChatCompletions(cfg, { ...baseBody, ...patch }, timeoutMs);

  // 智能降级：当用户使用 auto_detect 连接第三方 OpenAI 聚合中转站，而该中转站拒绝某个扩展联网字段（HTTP 400/422）时：
  // 1) 先尝试中转站通用的 plugins: [{ id: "web" }]；2) 仍不支持则降级为标准请求（部分中转站模型如 *-online / *-search 默认自带联网）
  if (!res.ok && (res.status === 400 || res.status === 422) && cfg.searchPlugin === 'auto_detect' && Object.keys(patch).length > 0) {
    if (plugin !== 'openrouter_online') {
      const tryOr = await postChatCompletions(cfg, { ...baseBody, plugins: [{ id: 'web' }] }, timeoutMs);
      if (tryOr.ok) {
        res = tryOr;
        plugin = 'openrouter_online';
      }
    }
    if (!res.ok) {
      const tryPlain = await postChatCompletions(cfg, baseBody, timeoutMs);
      if (tryPlain.ok) {
        res = tryPlain;
        plugin = 'none';
      }
    }
  }

  if (!res.ok) {
    throw badRequest(`AI 模型调用失败（${res.errMsg}）`);
  }

  // Kimi $web_search 原生内置工具两段式回传握手
  const firstChoice = res.data?.choices?.[0];
  const toolCalls = firstChoice?.message?.tool_calls;
  if (plugin === 'kimi_builtin_search' && Array.isArray(toolCalls) && toolCalls.length > 0) {
    const nextMessages: ChatMessage[] = [
      ...messages,
      {
        role: 'assistant',
        content: firstChoice.message.content ?? '',
        tool_calls: toolCalls,
      },
    ];
    for (const tc of toolCalls) {
      nextMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function?.name ?? '$web_search',
        content: tc.function?.arguments ?? '{}',
      });
    }
    const second = await postChatCompletions(cfg, { ...baseBody, messages: nextMessages, ...patch }, timeoutMs);
    if (second.ok) res = second;
  }

  const rawContent = res.data?.choices?.[0]?.message?.content;
  const content =
    typeof rawContent === 'string'
      ? rawContent.trim()
      : Array.isArray(rawContent)
        ? rawContent
            .map((part: { text?: string }) => part?.text ?? '')
            .join('\n')
            .trim()
        : '';

  const citations = dedupeCitations([...preFetchedCitations, ...extractAllCitations(res.data, content)]);
  return {
    content,
    citations,
    resolvedPlugin: plugin,
    model: String(res.data?.model || cfg.model),
  };
}

/** 调用 OpenAI 兼容 /v1/embeddings 生成商品语义向量（可选增强，未配置时静默跳过）。 */
export async function callEmbeddings(cfg: StoredAiConfig, texts: string[]): Promise<number[][] | null> {
  if (!cfg.embeddingModel || texts.length === 0) return null;
  try {
    const resp = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ model: cfg.embeddingModel, input: texts }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { data?: Array<{ index: number; embedding: number[] }> };
    if (!Array.isArray(data.data) || data.data.length !== texts.length) return null;
    return data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  } catch {
    return null;
  }
}
