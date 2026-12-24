import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;

const web = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  env = await setupTestEnv();
});

afterAll(async () => {
  await env?.close();
});

describe('auth & security', () => {
  it('rejects anonymous dashboard requests', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/api/products' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects wrong passwords', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'nope' } });
    expect(res.statusCode).toBe(401);
  });

  it('rejects writes without the client marker or from another origin', async () => {
    const noMarker = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: { cookie: env.cookie },
      payload: { platform: 'temu', name: 'x', url: 'https://www.temu.com/x.html' },
    });
    expect(noMarker.statusCode).toBe(403);
    const crossSite = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: { ...web(), origin: 'https://evil.example', host: 'radar.local' },
      payload: { platform: 'temu', name: 'x', url: 'https://www.temu.com/x.html' },
    });
    expect(crossSite.statusCode).toBe(403);
  });

  it('rejects bad worker tokens and does not send CORS headers', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: '/api/worker/heartbeat',
      headers: { authorization: 'Bearer srw_bad_token', 'x-radar-client': 'worker' },
      payload: { workerId: 'bad', label: 'bad', hostname: 'h', platformOs: 'win32' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('returns 404 for all removed RPA, Yingdao, and BitBrowser routes', async () => {
    const removedCalls: Array<{ method: 'GET' | 'POST' | 'PUT'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: '/api/yingdao/config' },
      { method: 'PUT', url: '/api/yingdao/config', payload: {} },
      { method: 'POST', url: '/api/yingdao/next-task', payload: {} },
      { method: 'POST', url: '/api/yingdao/ingest', payload: {} },
      { method: 'GET', url: '/api/yingdao/run-status/00000000-0000-0000-0000-000000000000' },
      { method: 'POST', url: '/api/rpa/dispatch', payload: {} },
      { method: 'GET', url: '/api/environments' },
      { method: 'GET', url: '/api/bitbrowser/profiles' },
      { method: 'PUT', url: '/api/bitbrowser/config', payload: {} },
      { method: 'POST', url: '/api/proxies/import-bitbrowser', payload: {} },
    ];
    for (const c of removedCalls) {
      const res = await env.app.inject({
        method: c.method,
        url: c.url,
        headers: web(),
        ...(c.payload !== undefined ? { payload: c.payload } : {}),
      });
      expect(res.statusCode, `${c.method} ${c.url}`).toBe(404);
    }
  });
});

describe('transactional scrape ingest, ranking, overview & AI workbench', () => {
  let trackId: number;

  it('creates a track and infers the site from the URL', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: web(),
      payload: { platform: 'walmart', name: '宠物用品', url: 'https://www.walmart.com/browse/pets/5440', targetCount: 10 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().site).toBe('US');
    trackId = res.json().id;
  });

  it('writes scraped items in one transaction and ranks by page position (excluding sponsored for natural rank)', async () => {
    // Page 2 items put before Page 1 items in array; Page 1 index 0 is sponsored
    const page2 = Array.from({ length: 5 }, (_, i) => obs(`p2-${i}`, 2, i));
    const page1 = [obs('ad', 1, 0, { sponsored: true }), ...Array.from({ length: 4 }, (_, i) => obs(`p1-${i}`, 1, i + 1))];

    const ing = await completeScrapeRun(
      env.db,
      {
        trackId,
        pages: 2,
        reason: 'target_reached',
        items: [...page2, ...page1],
      },
      env.config.timeZone,
    );
    expect(ing).toMatchObject({ ok: true, status: 'succeeded', accepted: 10 });

    const { rows } = await env.db.query(
      `SELECT p.external_id, rr.rank, rr.natural_rank FROM run_ranks rr JOIN products p ON p.id = rr.product_id
       WHERE rr.run_id = $1 ORDER BY rr.rank`,
      [ing.runId],
    );
    expect(rows.map((r) => r.external_id)).toEqual(['ad', 'p1-0', 'p1-1', 'p1-2', 'p1-3', 'p2-0', 'p2-1', 'p2-2', 'p2-3', 'p2-4']);
    expect(rows[0].natural_rank).toBeNull();
    expect(rows[1].natural_rank).toBe(1);
  });

  it('recomputes metrics and serves the ranked product list', async () => {
    const { processMetricQueue } = await import('../src/services/metrics');
    const { getSettings } = await import('../src/services/settings');
    await processMetricQueue(env.db, await getSettings(env.db), env.config.timeZone, 500);

    const res = await env.app.inject({ method: 'GET', url: '/api/products?sort=rank&order=asc', headers: web() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(10);
    expect(body.items[0].externalId).toBe('ad');
    expect(body.items[1]).toMatchObject({ externalId: 'p1-0', inTop: true, isNew: false, rank: { best: 2, natural: 1, trackName: '宠物用品' } });
  });

  it('supports standalone platform+site ingest & exact sales precision lock', async () => {
    await completeScrapeRun(
      env.db,
      {
        platform: 'walmart',
        site: 'US',
        items: [obs('lock', 1, 0, { position: null, sold: { value: 1285, precision: 'exact', capped: false, raw: null } })],
      },
      env.config.timeZone,
    );
    await completeScrapeRun(
      env.db,
      {
        platform: 'walmart',
        site: 'US',
        items: [obs('lock', 1, 0, { position: null, sold: { value: 1200, precision: 'approx', capped: false, raw: '1.2K+' } })],
      },
      env.config.timeZone,
    );
    const { rows } = await env.db.query(`SELECT sold_total, sold_precision FROM products WHERE external_id = 'lock'`);
    expect(rows[0]).toEqual({ sold_total: 1285, sold_precision: 'exact' });
  });

  it('reclaims timed-out leased runs and cancels active runs via /api/runs/:id/cancel', async () => {
    const { rows: r1 } = await env.db.query<{ id: string }>(
      `INSERT INTO runs (track_id, platform, site, target_count, status, lease_expires_at)
       VALUES ($1, 'walmart', 'US', 10, 'leased', now() - interval '5 seconds') RETURNING id`,
      [trackId],
    );
    const { reapExpiredRuns } = await import('../src/services/runs');
    expect(await reapExpiredRuns(env.db, env.config.timeZone)).toBe(1);
    const { rows: st1 } = await env.db.query<{ status: string }>(`SELECT status FROM runs WHERE id = $1`, [r1[0]!.id]);
    expect(st1[0]!.status).toBe('expired');

    const { rows: r2 } = await env.db.query<{ id: string }>(
      `INSERT INTO runs (track_id, platform, site, target_count, status, lease_expires_at)
       VALUES ($1, 'walmart', 'US', 10, 'leased', now() + interval '300 seconds') RETURNING id`,
      [trackId],
    );
    const cancelRes = await env.app.inject({ method: 'POST', url: `/api/runs/${r2[0]!.id}/cancel`, headers: web() });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json()).toEqual({ ok: true });

    const fin = await completeScrapeRun(
      env.db,
      { runId: r2[0]!.id, reason: 'aborted', pages: 1, items: [] },
      env.config.timeZone,
    );
    expect(fin.status).toBe('cancelled');
  });

  it('returns overview (with proxies & activeWindows) and product detail', async () => {
    const ov = await env.app.inject({ method: 'GET', url: '/api/overview', headers: web() });
    expect(ov.statusCode).toBe(200);
    expect(ov.json().activeWindows).toBe(0);
    expect(ov.json().environments).toBeUndefined();
    const { rows } = await env.db.query(`SELECT id FROM products WHERE external_id = 'p1-0'`);
    const detail = await env.app.inject({ method: 'GET', url: `/api/products/${rows[0].id}`, headers: web() });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().ranks[0]).toMatchObject({ rank: 2, naturalRank: 1 });
    const patch = await env.app.inject({
      method: 'PATCH',
      url: `/api/products/${rows[0].id}`,
      headers: web(),
      payload: { watch: 'starred', supplyCostCny: 20, titleZh: '测试中文标题' },
    });
    expect(patch.json()).toMatchObject({ note: { watch: 'starred', supplyCostCny: 20 }, product: { title: '测试中文标题', titleState: 'manual' } });
    expect(patch.json().marginRate).toBeTypeOf('number');
  });

  it('masks custom proxy credentials on tracks without exposing passwords', async () => {
    const fixedRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: web(),
      payload: {
        platform: 'ebay',
        name: 'eBay 专属代理脱敏测试',
        url: 'https://www.ebay.com/sch/i.html?_nkw=watch',
        priority: 8,
        proxyUrl: '198.51.100.22:50101:ebuser:supersecret',
      },
    });
    expect(fixedRes.statusCode).toBe(201);
    expect(fixedRes.json().proxyLabel).toBe('socks5://ebu***@198.51.100.22:50101');
    expect(JSON.stringify(fixedRes.json())).not.toContain('supersecret');
  });

  it('organizes product AI profiles, clusters cross-platform matches, and executes pluggable native web search', async () => {
    await completeScrapeRun(
      env.db,
      {
        platform: 'temu',
        site: 'US',
        pageUrl: 'https://www.temu.com/search_result.html?search_key=chopper',
        items: [
          obs('temu-chop-1', 1, 1, {
            position: null,
            title: '2026 Upgraded Multifunctional Mandoline Vegetable Chopper Onion Dicer',
            price: { amount: 6.99, currency: 'USD' },
          }),
        ],
      },
      env.config.timeZone,
    );
    await completeScrapeRun(
      env.db,
      {
        platform: 'walmart',
        site: 'US',
        pageUrl: 'https://www.walmart.com/search?q=vegetable+chopper',
        items: [
          obs('wm-chop-1', 1, 1, {
            position: null,
            title: 'Pro Kitchen Mandoline Vegetable Chopper Onion Dicer 14-in-1',
            price: { amount: 22.99, currency: 'USD' },
          }),
        ],
      },
      env.config.timeZone,
    );

    const receivedBodies: Array<Record<string, unknown>> = [];
    const mockOpenAi = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        receivedBodies.push(body);
        res.setHeader('Content-Type', 'application/json');

        const messages = (body.messages as Array<{ role: string; content: string }>) ?? [];
        const sys = messages[0]?.content ?? '';
        const usr = messages[messages.length - 1]?.content ?? '';

        if (sys.includes('商品数据清洗专家')) {
          const inputArr = JSON.parse(usr) as Array<{ id: number; title: string }>;
          const items = inputArr.map((it) => ({
            id: it.id,
            canonicalName: it.title.toLowerCase().includes('chopper')
              ? 'mandoline vegetable chopper onion dicer'
              : `generic item ${it.id}`,
            canonicalNameZh: it.title.toLowerCase().includes('chopper') ? '多功能护手切菜器' : `测试商品${it.id}`,
            categoryStd: it.title.toLowerCase().includes('chopper') ? '家居厨房 > 备餐切配' : '其他',
            searchQueries: {
              global: ['mandoline vegetable chopper'],
              amazon: 'mandoline vegetable chopper dicer',
              social: 'vegetable chopper blade broken reddit',
              supply1688: ['多功能切菜器 护手 跨境'],
            },
            attributes: {
              material: 'ABS+420不锈钢',
              weightGramsEst: 680,
              shippingTier: '标准件(0.5-2kg)',
              ipRiskLevel: 'low',
              sellingPoints: ['可拆卸清洗', '带护手器'],
              complianceNotes: ['FDA食品接触'],
            },
          }));
          res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: JSON.stringify({ items }) } }] }));
          return;
        }

        if (sys.includes('供应链财务总监')) {
          res.end(
            JSON.stringify({
              model: body.model,
              search_info: {
                search_results: [
                  { title: 'Amazon Best Sellers Kitchen Choppers', url: 'https://www.amazon.com/bestsellers/kitchen/chopper' },
                ],
              },
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summaryMd: 'Temu 端售价 $6.99，Amazon 同款主流售价 $21.99-$26.99，跨平台价差超 3 倍，改款加厚刀片卡扣后毛利可观。',
                      marketPrice: {
                        amazonPriceRangeUsd: '$21.99 - $26.99',
                        independentSiteRangeUsd: '$24.99 - $32.00',
                        pricePositioning: '极具跨平台套利空间',
                        competitors: [
                          { platform: 'Amazon', title: 'Fullstar Vegetable Chopper', priceText: '$24.99', url: 'https://www.amazon.com/dp/B0764HS4SL' },
                          { platform: 'BadUrl', title: 'Malformed Link Test', priceText: '$19.99', url: 'https://' },
                        ],
                      },
                      socialPainpoints: {
                        buzzLevel: 'high',
                        trendSummary: 'TikTok 厨房解压备餐视频播放量高',
                        painPoints: ['切硬质胡萝卜时塑料压板易裂', '网格清洗困难'],
                        redesignIdeas: ['升级加厚Tritan压板并附赠双排清洁叉'],
                      },
                      supply1688: {
                        keywords1688: ['多功能切菜器 14件套 跨境'],
                        wholesaleRangeCny: '¥15.5 - ¥21.0',
                        estimatedSupplyCostCny: '¥18',
                        estimatedShippingCny: '28元',
                        estimatedMarginRate: '36%',
                        verdict: 'strong_buy',
                        verdictReason: '跨站溢价充足且痛点明确',
                      },
                    }),
                  },
                },
              ],
            }),
          );
          return;
        }

        res.end(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  content: '推荐立项「多功能护手切菜器」，详见 [Amazon Kitchen](https://www.amazon.com/kitchen-chopper)。',
                  annotations: [
                    {
                      type: 'url_citation',
                      url_citation: { title: 'Amazon Kitchen Chopper', url: 'https://www.amazon.com/kitchen-chopper' },
                    },
                  ],
                },
              },
            ],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockOpenAi.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockOpenAi.address() as { port: number };
    const mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const savedCfg = await env.app.inject({
        method: 'PUT',
        url: '/api/ai/config',
        headers: web(),
        payload: {
          enabled: true,
          baseUrl: mockBaseUrl,
          apiKey: 'sk-test-secret-key-999',
          model: 'qwen-plus',
          searchPlugin: 'auto_detect',
          cacheDays: 7,
        },
      });
      expect(savedCfg.statusCode).toBe(200);
      expect(savedCfg.json().hasApiKey).toBe(true);

      const tested = await env.app.inject({
        method: 'POST',
        url: '/api/ai/test',
        headers: web(),
        payload: { testWebSearch: true },
      });
      expect(tested.statusCode).toBe(200);
      expect(tested.json().resolvedPlugin).toBe('qwen_enable_search');
      expect(receivedBodies[receivedBodies.length - 1]?.enable_search).toBe(true);

      const orgRes = await env.app.inject({
        method: 'POST',
        url: '/api/ai/organize',
        headers: web(),
        payload: { limit: 50, forceReanalyze: true },
      });
      expect(orgRes.statusCode).toBe(200);
      expect(orgRes.json().clusters).toBeGreaterThanOrEqual(1);

      const clustersRes = await env.app.inject({ method: 'GET', url: '/api/ai/clusters', headers: web() });
      const chopCluster = (clustersRes.json() as Array<{ titleZh: string; priceSpreadRatio: number }>).find(
        (c) => c.titleZh === '多功能护手切菜器',
      );
      expect(chopCluster).toBeDefined();
      expect(chopCluster!.priceSpreadRatio).toBeCloseTo(3.29, 1);

      const wmRow = await env.db.query<{ id: number }>(`SELECT id FROM products WHERE external_id = 'wm-chop-1'`);
      const wmId = wmRow.rows[0]!.id;

      const deepDive = await env.app.inject({
        method: 'POST',
        url: `/api/ai/products/${wmId}/research`,
        headers: web(),
        payload: {},
      });
      expect(deepDive.statusCode).toBe(200);
      expect(deepDive.json().latestIntel.supply1688).toMatchObject({
        estimatedSupplyCostCny: 18,
        estimatedShippingCny: 28,
        verdict: 'strong_buy',
      });

      const applied = await env.app.inject({
        method: 'POST',
        url: `/api/ai/products/${wmId}/apply-cost`,
        headers: web(),
      });
      expect(applied.statusCode).toBe(200);
      expect(applied.json()).toMatchObject({ supplyCostCny: 18, shippingCostCny: 28 });

      const askRes = await env.app.inject({
        method: 'POST',
        url: '/api/ai/ask',
        headers: web(),
        payload: { prompt: '分析库内切菜器的跨平台价差与全网立项可行性', enableWebSearch: true },
      });
      expect(askRes.statusCode).toBe(200);
      expect(askRes.json().webSearchUsed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => mockOpenAi.close(() => resolve()));
    }
  });
});
