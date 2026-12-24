import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
let mockAi: Server;
let aiPort = 0;

const adminWeb = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
const userWeb = (cookie: string) => ({ cookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  mockAi = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        model: 'qwen-plus',
        choices: [{ message: { content: '这是当前租户专属的 AI 选品分析结论。' } }],
      }),
    );
  });
  await new Promise<void>((resolve) => {
    mockAi.listen(0, '127.0.0.1', () => {
      const addr = mockAi.address();
      if (addr && typeof addr === 'object') aiPort = addr.port;
      resolve();
    });
  });

  env = await setupTestEnv();

  // Seed a track + 2 products + AI config as Admin
  const tr = await env.app.inject({
    method: 'POST',
    url: '/api/tracks',
    headers: adminWeb(),
    payload: {
      platform: 'ebay',
      name: 'eBay 多租户测试榜单',
      url: 'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355',
      proxyUrl: 'socks5://u:topsecret@203.0.113.20:50101',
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
        obs('MT_PROD_1', 1, 0, { title: 'Tenant Item Alpha', price: { amount: 25, currency: 'USD' } }),
        obs('MT_PROD_2', 1, 1, { title: 'Tenant Item Beta', price: { amount: 35, currency: 'USD' } }),
      ],
    },
    env.config.timeZone,
  );

  await env.app.inject({
    method: 'PUT',
    url: '/api/ai/config',
    headers: adminWeb(),
    payload: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${aiPort}/v1`,
      apiKey: 'sk-admin-only-secret-9999',
      model: 'qwen-plus',
      searchPlugin: 'none',
    },
  });
});

afterAll(async () => {
  mockAi?.close();
  await env?.close();
});

async function loginAs(username: string, password: string) {
  const res = await env.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password },
  });
  const rawCookie = String(res.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  return { statusCode: res.statusCode, body: res.json(), cookie: rawCookie };
}

describe('Multi-Tenant Roles (Admin vs User) & Per-User Workspace Isolation', () => {
  let user1Id = 0;
  let user1Cookie = '';
  let user2Cookie = '';

  it('allows Admin to create normal users and blocks self-demotion/self-deletion', async () => {
    const meAdmin = (await env.app.inject({ method: 'GET', url: '/api/auth/me', headers: adminWeb() })).json();
    expect(meAdmin.role).toBe('admin');

    // Admin cannot demote or delete themselves
    const selfDemote = await env.app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${meAdmin.id}`,
      headers: adminWeb(),
      payload: { role: 'user' },
    });
    expect(selfDemote.statusCode).toBe(400);

    const selfDel = await env.app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${meAdmin.id}`,
      headers: adminWeb(),
    });
    expect(selfDel.statusCode).toBe(400);

    // Create two regular tenant users
    const u1 = await env.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminWeb(),
      payload: { username: 'buyer_alice', displayName: '选品员 Alice', password: 'alice-password-123', role: 'user' },
    });
    expect(u1.statusCode).toBe(201);
    expect(u1.json()).toMatchObject({ username: 'buyer_alice', displayName: '选品员 Alice', role: 'user', enabled: true });
    user1Id = u1.json().id;

    const u2 = await env.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminWeb(),
      payload: { username: 'buyer_bob', displayName: '选品员 Bob', password: 'bob-password-123', role: 'user' },
    });
    expect(u2.statusCode).toBe(201);

    const l1 = await loginAs('buyer_alice', 'alice-password-123');
    expect(l1.statusCode).toBe(200);
    expect(l1.body).toMatchObject({ username: 'buyer_alice', role: 'user' });
    user1Cookie = l1.cookie;

    const l2 = await loginAs('buyer_bob', 'bob-password-123');
    expect(l2.statusCode).toBe(200);
    user2Cookie = l2.cookie;
  });

  it('lets normal users browse products & use AI, while isolating watch/notes/costs/reports per tenant', async () => {
    // Normal user sees tracks for filtering, with proxy details stripped
    const tracksRes = await env.app.inject({ method: 'GET', url: '/api/tracks', headers: userWeb(user1Cookie) });
    expect(tracksRes.statusCode).toBe(200);
    expect(tracksRes.json()[0]).toMatchObject({
      name: 'eBay 多租户测试榜单',
      proxyLabel: null,
      hasCustomProxy: false,
    });

    const list1 = (await env.app.inject({ method: 'GET', url: '/api/products', headers: userWeb(user1Cookie) })).json();
    expect(list1.total).toBe(2);
    const pAlphaId = list1.items.find((x: { externalId: string }) => x.externalId === 'MT_PROD_1').id as number;
    const pBetaId = list1.items.find((x: { externalId: string }) => x.externalId === 'MT_PROD_2').id as number;

    // Alice stars Alpha + enters secret supply cost, and ignores Beta
    const patchAlpha = await env.app.inject({
      method: 'PATCH',
      url: `/api/products/${pAlphaId}`,
      headers: userWeb(user1Cookie),
      payload: { watch: 'starred', note: 'Alice 独家 1688 厂家', supplyCostCny: 16.5 },
    });
    expect(patchAlpha.statusCode).toBe(200);
    expect(patchAlpha.json().note).toMatchObject({ watch: 'starred', note: 'Alice 独家 1688 厂家', supplyCostCny: 16.5 });

    await env.app.inject({
      method: 'POST',
      url: '/api/products/watch',
      headers: userWeb(user1Cookie),
      payload: { ids: [pBetaId], watch: 'ignored' },
    });

    // Alice's default view hides Beta (total = 1), watch count = 1
    const aliceAfter = (await env.app.inject({ method: 'GET', url: '/api/products', headers: userWeb(user1Cookie) })).json();
    expect(aliceAfter.total).toBe(1);
    expect(aliceAfter.counts.watch).toBe(1);

    // Bob's workspace is 100% isolated: still sees both products, watch = 0, and cannot see Alice's private note/cost!
    const bobList = (await env.app.inject({ method: 'GET', url: '/api/products', headers: userWeb(user2Cookie) })).json();
    expect(bobList.total).toBe(2);
    expect(bobList.counts.watch).toBe(0);
    const bobAlpha = (await env.app.inject({ method: 'GET', url: `/api/products/${pAlphaId}`, headers: userWeb(user2Cookie) })).json();
    expect(bobAlpha.note).toMatchObject({ watch: null, note: null, supplyCostCny: null });

    // Alice uses AI Analyst — report belongs to Alice, Bob's report list stays empty
    const askRes = await env.app.inject({
      method: 'POST',
      url: '/api/ai/ask',
      headers: userWeb(user1Cookie),
      payload: { prompt: '帮我分析 Alpha 商品的利润空间', enableWebSearch: false },
    });
    expect(askRes.statusCode).toBe(200);

    const aliceReports = (await env.app.inject({ method: 'GET', url: '/api/ai/reports', headers: userWeb(user1Cookie) })).json();
    const bobReports = (await env.app.inject({ method: 'GET', url: '/api/ai/reports', headers: userWeb(user2Cookie) })).json();
    expect(aliceReports).toHaveLength(1);
    expect(bobReports).toHaveLength(0);
  });

  it('rejects normal users with 403 Forbidden on all Admin, Scraper, Proxy, and AI-Key endpoints', async () => {
    const pId = (await env.app.inject({ method: 'GET', url: '/api/products', headers: adminWeb() })).json().items[0].id as number;

    const adminOnlyCalls: Array<{
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: 'GET', url: '/api/admin/users' },
      { method: 'POST', url: '/api/admin/users', payload: { username: 'hacker', password: 'password123', role: 'admin' } },
      { method: 'GET', url: '/api/overview' },
      { method: 'GET', url: '/api/scraper/config' },
      { method: 'PUT', url: '/api/scraper/config', payload: { engine: 'patchright' } },
      { method: 'GET', url: '/api/proxies' },
      { method: 'GET', url: '/api/ai/config' },
      { method: 'PUT', url: '/api/ai/config', payload: { enabled: false } },
      { method: 'GET', url: '/api/settings' },
      { method: 'POST', url: '/api/tracks', payload: { platform: 'temu', name: 'x', url: 'https://www.temu.com/x.html' } },
      { method: 'GET', url: '/api/events' },
      { method: 'POST', url: '/api/maintenance/purge', payload: { confirm: '清空采集数据' } },
      { method: 'PATCH', url: `/api/products/${pId}`, payload: { titleZh: '越权篡改全库标题' } },
    ];

    for (const c of adminOnlyCalls) {
      const res = await env.app.inject({
        method: c.method,
        url: c.url,
        headers: userWeb(user1Cookie),
        ...(c.payload !== undefined ? { payload: c.payload } : {}),
      });
      expect(res.statusCode, `${c.method} ${c.url}`).toBe(403);
    }
  });

  it('immediately revokes active sessions when Admin disables a user account', async () => {
    const disRes = await env.app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${user1Id}`,
      headers: adminWeb(),
      payload: { enabled: false },
    });
    expect(disRes.statusCode).toBe(200);

    // Existing session cookie is immediately rejected
    const afterDis = await env.app.inject({ method: 'GET', url: '/api/products', headers: userWeb(user1Cookie) });
    expect(afterDis.statusCode).toBe(401);

    // Re-login is blocked with 403
    const relogin = await loginAs('buyer_alice', 'alice-password-123');
    expect(relogin.statusCode).toBe(403);
  });
});
