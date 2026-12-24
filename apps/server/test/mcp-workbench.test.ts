import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
let memberCookie = '';

const adminWeb = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
const userWeb = () => ({ cookie: memberCookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  env = await setupTestEnv();

  // Seed products directly via transactional scrape ingest
  const tr = await env.app.inject({
    method: 'POST',
    url: '/api/tracks',
    headers: adminWeb(),
    payload: {
      platform: 'walmart',
      name: 'Walmart MCP 测试榜单',
      url: 'https://www.walmart.com/search?q=solar+lantern&sort=best_seller',
    },
  });
  const trackId = tr.json().id as number;

  await completeScrapeRun(
    env.db,
    {
      trackId,
      pages: 1,
      reason: 'list_exhausted',
      items: [
        obs('WM_SOLAR_1', 1, 0, {
          title: 'Solar Camping Lantern Rechargeable Waterproof',
          price: { amount: 24.99, currency: 'USD' },
          rating: 4.1,
          reviews: 86,
        }),
        obs('WM_SOLAR_2', 1, 1, {
          title: 'Mini LED Tent Light',
          price: { amount: 9.99, currency: 'USD' },
          rating: 4.8,
          reviews: 12,
        }),
      ],
    },
    env.config.timeZone,
  );

  // Create a regular user account and log in
  await env.app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: adminWeb(),
    payload: { username: 'mcp_member', displayName: '选品员小李', password: 'MemberPassword123', role: 'user' },
  });
  const loginRes = await env.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'mcp_member', password: 'MemberPassword123' },
  });
  memberCookie = loginRes.headers['set-cookie']
    ? (Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'][0]! : loginRes.headers['set-cookie']).split(';')[0]!
    : '';
});

afterAll(async () => {
  await env?.close();
});

describe('MCP Streamable HTTP Server & Pluggable Tool Packs', () => {
  it('negotiates MCP initialize, exposes all 13 tools to Admin, and fast-creates target tracks & shop monitors', async () => {
    const wbRes = await env.app.inject({ method: 'GET', url: '/api/mcp/workbench', headers: adminWeb() });
    expect(wbRes.statusCode).toBe(200);
    const wb = wbRes.json();
    expect(wb.tools.length).toBe(13);
    const token = wb.mcpEndpointUrl.split('/api/mcp/')[1];
    expect(token).toMatch(/^rmcp_/);

    // 1. initialize
    const initRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-test', version: '1.0' } },
      },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.headers['mcp-session-id']).toBeTruthy();
    expect(initRes.json().result.serverInfo.name).toBe('selection-radar-mcp');

    // 2. notifications/initialized -> 202 Accepted
    const notifRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notifRes.statusCode).toBe(202);

    // 3. tools/list -> 13 tools for admin
    const listRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(listRes.json().result.tools.length).toBe(13);

    // 4. Precision search via radar_search_products (maxRating <= 4.2)
    const searchRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'radar_search_products',
          arguments: { platform: 'walmart', maxRating: 4.2, minReviews: 50 },
        },
      },
    });
    const searchData = JSON.parse(searchRes.json().result.content[0].text);
    expect(searchData.matchedTotal).toBe(1);
    expect(searchData.items[0].externalId).toBe('WM_SOLAR_1');
    const prodId = searchData.items[0].id as number;

    // 5. Profit margin calculation & note writeback
    const marginRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'radar_calc_profit_margin',
          arguments: { productId: prodId, supplyCostCny: 28, shippingCostCny: 16, feeRate: 0.15, saveToProductNote: true },
        },
      },
    });
    const marginData = JSON.parse(marginRes.json().result.content[0].text);
    expect(marginData.salePriceUsd).toBe(24.99);
    expect(marginData.netProfitUsd).toBeGreaterThan(10);
    expect(marginData.savedToUserNote).toBe(true);

    // 6. Fast target task creation via searchKeyword (no manual URL needed!)
    const createTrackRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'radar_create_track',
          arguments: {
            platform: 'ebay',
            name: 'eBay 美国 · 太阳能庭院灯热销',
            searchKeyword: 'solar garden lights',
            targetCount: 60,
          },
        },
      },
    });
    const createdTrack = JSON.parse(createTrackRes.json().result.content[0].text);
    expect(createdTrack.ok).toBe(true);
    expect(createdTrack.url).toContain('ebay.com/sch/i.html');
    expect(createdTrack.url).toContain('LH_BIN=1');

    // 7. Fast competitor shop monitor creation
    const shopRes = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${token}`,
      payload: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'radar_add_shop_monitor',
          arguments: { platform: 'ebay', shopInput: 'ankerdirect', name: 'Anker eBay 官方店' },
        },
      },
    });
    const createdShop = JSON.parse(shopRes.json().result.content[0].text);
    expect(createdShop.ok).toBe(true);
    expect(createdShop.normalizedUrl).toContain('ankerdirect');
  });

  it('strictly isolates MCP tools by tenant role (regular user sees 8 read/workspace tools, blocked from admin task ops)', async () => {
    const wbRes = await env.app.inject({ method: 'GET', url: '/api/mcp/workbench', headers: userWeb() });
    expect(wbRes.statusCode).toBe(200);
    const wb = wbRes.json();
    expect(wb.tools.length).toBe(8);
    expect(wb.tools.some((t: { pack: string }) => t.pack === 'tasks')).toBe(false);

    const userToken = wb.mcpEndpointUrl.split('/api/mcp/')[1];

    // Regular user attempts to call admin tool radar_create_track -> rejected with isError: true
    const blockedCall = await env.app.inject({
      method: 'POST',
      url: `/api/mcp/${userToken}`,
      payload: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'radar_create_track',
          arguments: { platform: 'temu', name: '越权测试', searchKeyword: 'pet' },
        },
      },
    });
    expect(blockedCall.json().result.isError).toBe(true);
    expect(blockedCall.json().result.content[0].text).toContain('仅限管理员');
  });
});
