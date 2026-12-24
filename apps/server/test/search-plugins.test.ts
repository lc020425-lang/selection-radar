import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { StoredAiConfig } from '../src/ai/config';
import { callChatWithWebSearch, resolveWebSearchPlugin } from '../src/ai/searchPlugins';

function baseCfg(port: number, patch: Partial<StoredAiConfig> = {}): StoredAiConfig {
  return {
    enabled: true,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-unit-test',
    model: 'gpt-4o',
    embeddingModel: '',
    searchPlugin: 'auto_detect',
    searchApiKey: '',
    customSearchJson: '',
    cacheDays: 7,
    ...patch,
  };
}

let activeServer: Server | null = null;
afterEach(async () => {
  if (activeServer) {
    const s = activeServer;
    activeServer = null;
    await new Promise<void>((r) => s.close(() => r()));
  }
});

async function startMock(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (body: any, attempt: number) => { status?: number; json: unknown },
): Promise<{ port: number; requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = [];
  let attempt = 0;
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      attempt++;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push(body);
      const out = handler(body, attempt);
      res.statusCode = out.status ?? 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out.json));
    });
  });
  activeServer = srv;
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { port: (srv.address() as { port: number }).port, requests };
}

describe('pluggable native web search adapters', () => {
  it('auto-detects provider plugin from model name and gateway URL', () => {
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'gemini-2.5-pro' }), true)).toBe('gemini_google_search');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'qwen-max-latest' }), true)).toBe('qwen_enable_search');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'kimi-k2-0711-preview' }), true)).toBe('kimi_builtin_search');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'glm-4-plus' }), true)).toBe('glm_web_search');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'sonar-pro' }), true)).toBe('perplexity_sonar');
    expect(resolveWebSearchPlugin(baseCfg(80, { baseUrl: 'https://openrouter.ai/api/v1' }), true)).toBe('openrouter_online');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'gpt-4o' }), true)).toBe('openai_web_search');
    expect(resolveWebSearchPlugin(baseCfg(80, { model: 'gpt-4o' }), false)).toBe('none');
  });

  it('completes Kimi two-round $web_search builtin_function handshake', async () => {
    const { port, requests } = await startMock((_body, attempt) => {
      if (attempt === 1) {
        return {
          json: {
            model: 'kimi-k2',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_ws_1',
                      type: 'builtin_function',
                      function: { name: '$web_search', arguments: '{"query":"Amazon pet brush price"}' },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      return {
        json: {
          model: 'kimi-k2',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: 'Amazon 宠物梳均价 $14.99，参考 [Amazon Pet](https://www.amazon.com/pet-brush)',
              },
            },
          ],
        },
      };
    });

    const res = await callChatWithWebSearch(baseCfg(port, { model: 'kimi-k2', searchPlugin: 'auto_detect' }), {
      messages: [{ role: 'user', content: '查一下宠物梳价格' }],
      enableWebSearch: true,
    });

    expect(requests.length).toBe(2);
    expect(requests[0]?.tools).toEqual([{ type: 'builtin_function', function: { name: '$web_search' } }]);
    const secondMsgs = requests[1]?.messages as Array<{ role: string; name?: string }>;
    expect(secondMsgs.some((m) => m.role === 'tool' && m.name === '$web_search')).toBe(true);
    expect(res.resolvedPlugin).toBe('kimi_builtin_search');
    expect(res.citations[0]?.url).toBe('https://www.amazon.com/pet-brush');
  });

  it('extracts citations across GLM web_search, Gemini groundingChunks, Perplexity citations, and custom_json', async () => {
    const { port, requests } = await startMock(() => ({
      json: {
        model: 'custom-gateway-model',
        citations: ['https://www.reddit.com/r/BuyItForLife/comments/chopper'],
        web_search: [{ title: '1688 切菜器源头厂', link: 'https://s.1688.com/selloffer/chopper.html', content: '批发 ¥16' }],
        choices: [
          {
            groundingMetadata: {
              groundingChunks: [{ web: { title: 'Walmart Chopper', uri: 'https://www.walmart.com/ip/12345' } }],
            },
            message: { content: '综合多方行情完成对比。' },
          },
        ],
      },
    }));

    const res = await callChatWithWebSearch(
      baseCfg(port, {
        model: 'custom-gateway-model',
        searchPlugin: 'custom_json',
        customSearchJson: '{"enable_internet":true,"search_depth":"high"}',
      }),
      {
        messages: [{ role: 'user', content: '测试多格式引用解析' }],
        enableWebSearch: true,
      },
    );

    expect(requests[0]?.enable_internet).toBe(true);
    expect(requests[0]?.search_depth).toBe('high');
    expect(res.citations.map((c) => c.url)).toEqual([
      'https://www.reddit.com/r/BuyItForLife/comments/chopper',
      'https://s.1688.com/selloffer/chopper.html',
      'https://www.walmart.com/ip/12345',
    ]);
  });

  it('gracefully falls back when a third-party OpenAI relay rejects web_search_options with HTTP 400', async () => {
    const { port, requests } = await startMock((body) => {
      if (body.web_search_options) {
        return { status: 400, json: { error: { message: 'Unknown parameter: web_search_options' } } };
      }
      if (body.plugins) {
        return {
          json: {
            model: 'gpt-4o-relay',
            choices: [
              {
                message: {
                  content: '通过 OpenRouter/NewAPI plugins:web 成功联网返回。',
                  annotations: [{ url_citation: { title: 'eBay Trend', url: 'https://www.ebay.com/b/Trending' } }],
                },
              },
            ],
          },
        };
      }
      return { status: 500, json: { error: { message: 'unexpected' } } };
    });

    const res = await callChatWithWebSearch(baseCfg(port, { model: 'gpt-4o-relay', searchPlugin: 'auto_detect' }), {
      messages: [{ role: 'user', content: '测试中转站联网参数自动降级' }],
      enableWebSearch: true,
    });

    expect(requests.length).toBe(2);
    expect(res.resolvedPlugin).toBe('openrouter_online');
    expect(res.citations[0]?.url).toBe('https://www.ebay.com/b/Trending');
  });

  it('omits temperature on *-search-preview models to avoid OpenAI 400 error', async () => {
    const { port, requests } = await startMock(() => ({
      json: {
        model: 'gpt-4o-search-preview',
        choices: [{ message: { content: 'ok' } }],
      },
    }));

    await callChatWithWebSearch(baseCfg(port, { model: 'gpt-4o-search-preview', searchPlugin: 'openai_web_search' }), {
      messages: [{ role: 'user', content: 'hi' }],
      enableWebSearch: true,
    });

    expect(requests[0]?.temperature).toBeUndefined();
    expect(requests[0]?.web_search_options).toBeUndefined();
  });
});
