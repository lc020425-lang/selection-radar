import { createServer, type Server } from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { directJsonPost } from '../src/scraper/directHttp';
import { hubPost } from '../src/scraper/remoteWorker';
import type { StoredScraperConfig } from '../src/scraper/config';
import {
  applyStrictGeoFence,
  pickAccountForTrack,
  pickProxyForTrack,
  settleProxyHealth,
} from '../src/scraper/service';
import { setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
let userCookie = '';
const adminWeb = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
const userWeb = () => ({ cookie: userCookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  env = await setupTestEnv();
  await env.app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: adminWeb(),
    payload: { username: 'iso_member', password: 'MemberPassword123', role: 'user' },
  });
  const loginRes = await env.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'iso_member', password: 'MemberPassword123' },
  });
  userCookie = String(loginRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
});

afterAll(async () => {
  await env?.close();
});

async function insertProxy(opts: {
  label: string;
  proxyUrl: string;
  country: string;
  status?: 'idle' | 'busy' | 'cooldown' | 'error';
  healthScore?: number;
  enabled?: boolean;
  lastError?: string | null;
}): Promise<number> {
  const { rows } = await env.db.query<{ id: number }>(
    `INSERT INTO proxies (label, proxy_url, masked_label, country, status, health_score, enabled, last_error)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      opts.label,
      opts.proxyUrl,
      opts.country,
      opts.status ?? 'idle',
      opts.healthScore ?? 95,
      opts.enabled ?? true,
      opts.lastError ?? null,
    ],
  );
  return Number(rows[0]!.id);
}

describe('Per-platform proxy cooldown isolation, strict geo-fence, account diagnostics & direct Hub HTTP', () => {
  it('isolates eBay rate-limit cooldown on a US proxy so Temu/Amazon/Walmart still use it cleanly', async () => {
    await env.db.query('DELETE FROM proxies');
    const us03Id = await insertProxy({ label: 'US-03', proxyUrl: 'http://198.51.100.3:42003', country: 'US' });
    const us04Id = await insertProxy({ label: 'US-04', proxyUrl: 'http://198.51.100.4:42004', country: 'US' });

    // eBay blocked on US-03 -> must set platform_cooldowns.ebay ONLY (global status stays idle!)
    await settleProxyHealth(env.db, us03Id, 'blocked', 'eBay 返回临时限流错误页', 12, 'ebay');

    const listAfterBlock = await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() });
    expect(listAfterBlock.statusCode).toBe(200);
    const us03 = listAfterBlock.json().find((p: { id: number }) => p.id === us03Id);
    expect(us03.status).toBe('idle');
    expect(us03.cooldownUntil).toBeNull();
    expect(us03.platformCooldowns?.ebay).toBeDefined();
    expect(us03.platformCooldowns.ebay.hits).toBe(1);
    expect(us03.platformCooldowns.ebay.error).toContain('eBay');
    expect(us03.platformCooldowns.temu).toBeUndefined();

    // eBay MUST skip US-03 and pick US-04
    const ebayPick = await pickProxyForTrack(env.db, {
      proxy_id: null,
      proxy_url: null,
      proxy_label: null,
      site: 'US',
      platform: 'ebay',
    });
    expect(ebayPick.proxyId).toBe(us04Id);

    // Release US-04 back to busy/excluded and verify Temu STILL picks US-03 (zero cross-platform poisoning!)
    const temuPick = await pickProxyForTrack(env.db, {
      proxy_id: null,
      proxy_url: null,
      proxy_label: null,
      site: 'US',
      platform: 'temu',
      excludeProxyIds: [us04Id],
    });
    expect(temuPick.proxyId).toBe(us03Id);

    // Succeeding on Temu keeps eBay's cooldown intact, while succeeding on eBay clears eBay's cooldown
    await settleProxyHealth(env.db, us03Id, 'succeeded', null, 12, 'temu');
    const afterTemuOk = (await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() }))
      .json()
      .find((p: { id: number }) => p.id === us03Id);
    expect(afterTemuOk.platformCooldowns?.ebay).toBeDefined();

    await settleProxyHealth(env.db, us03Id, 'succeeded', null, 12, 'ebay');
    const afterEbayOk = (await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() }))
      .json()
      .find((p: { id: number }) => p.id === us03Id);
    expect(afterEbayOk.platformCooldowns?.ebay).toBeUndefined();
  });

  it('marks global status=error ONLY on genuine TCP/proxy failures', async () => {
    await env.db.query('DELETE FROM proxies');
    const brokenId = await insertProxy({ label: 'US-Dead', proxyUrl: 'http://198.51.100.99:42099', country: 'US' });

    await settleProxyHealth(
      env.db,
      brokenId,
      'failed',
      '页面加载失败：net::ERR_PROXY_CONNECTION_FAILED',
      15,
      'ebay',
    );

    const row = (await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() }))
      .json()
      .find((p: { id: number }) => p.id === brokenId);
    expect(row.status).toBe('error');
    expect(row.lastError).toContain('ERR_PROXY_CONNECTION_FAILED');
  });

  it('enforces strict regional geo-fence preventing US Temu -> MY and MX Mercado Libre -> NL when Americas nodes exist', async () => {
    // Pure unit assertion on applyStrictGeoFence
    const fencedUs = applyStrictGeoFence(
      [
        { id: 1, country: 'MY' },
        { id: 2, country: 'NL' },
        { id: 3, country: 'US' },
      ],
      'US',
      'temu',
    );
    expect(fencedUs.map((x) => x.country)).toEqual(['US']);

    const fencedMx = applyStrictGeoFence(
      [
        { id: 1, country: 'NL' },
        { id: 2, country: 'SG' },
        { id: 3, country: 'US' },
        { id: 4, country: 'MX' },
      ],
      'MX',
      'mercadolibre',
    );
    expect(fencedMx.map((x) => x.country)).toEqual(['US', 'MX']);

    // DB end-to-end: US proxy is busy (e.g. Amazon running), MY proxy is idle -> US Temu MUST reuse busy US, NEVER jump to MY!
    await env.db.query('DELETE FROM proxies');
    const usBusyId = await insertProxy({
      label: 'US-Busy-Healthy',
      proxyUrl: 'http://198.51.100.11:42011',
      country: 'US',
      status: 'busy',
      healthScore: 92,
    });
    await insertProxy({
      label: 'MY-Idle',
      proxyUrl: 'http://198.51.100.12:42012',
      country: 'MY',
      status: 'idle',
      healthScore: 100,
    });

    const temuPick = await pickProxyForTrack(env.db, {
      proxy_id: null,
      proxy_url: null,
      proxy_label: null,
      site: 'US',
      platform: 'temu',
    });
    expect(temuPick.proxyId).toBe(usBusyId);

    // MX Mercado Libre whose bound US proxy is errored + idle NL proxy + idle US proxy -> MUST pick US (Americas), NEVER NL!
    await env.db.query('DELETE FROM proxies');
    const brokenBoundId = await insertProxy({
      label: 'US-Local-Broken',
      proxyUrl: 'http://127.0.0.1:17891',
      country: 'US',
      status: 'error',
      healthScore: 20,
      lastError: 'ECONNREFUSED',
    });
    const nlIdleId = await insertProxy({
      label: 'NL-Idle',
      proxyUrl: 'http://198.51.100.20:42020',
      country: 'NL',
      status: 'idle',
      healthScore: 100,
    });
    const usHealthyId = await insertProxy({
      label: 'US-Healthy',
      proxyUrl: 'http://198.51.100.21:42021',
      country: 'US',
      status: 'idle',
      healthScore: 88,
    });

    const mlPick = await pickProxyForTrack(env.db, {
      proxy_id: brokenBoundId,
      proxy_url: null,
      proxy_label: null,
      site: 'MX',
      platform: 'mercadolibre',
    });
    expect(mlPick.proxyId).toBe(usHealthyId);
    expect(mlPick.proxyId).not.toBe(nlIdleId);
  });

  it('supports POST /api/proxies/reset-cooldowns (single-platform & global) and POST /api/scraper/batch/resume with admin guard', async () => {
    await env.db.query('DELETE FROM proxies');
    const p1 = await insertProxy({ label: 'US-MultiCool', proxyUrl: 'http://198.51.100.31:42031', country: 'US' });
    await settleProxyHealth(env.db, p1, 'blocked', 'eBay 限流', 10, 'ebay');
    await settleProxyHealth(env.db, p1, 'blocked', 'Temu 滑块', 10, 'temu');

    // Non-admin user receives 403
    const userDeny = await env.app.inject({
      method: 'POST',
      url: '/api/proxies/reset-cooldowns',
      headers: userWeb(),
      payload: { platform: 'ebay' },
    });
    expect(userDeny.statusCode).toBe(403);

    // Single-platform reset clears ONLY ebay, preserves temu
    const resetEbay = await env.app.inject({
      method: 'POST',
      url: '/api/proxies/reset-cooldowns',
      headers: adminWeb(),
      payload: { platform: 'ebay' },
    });
    expect(resetEbay.statusCode).toBe(200);
    expect(resetEbay.json()).toEqual({ ok: true, resetCount: 1 });

    const afterEbay = (await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() }))
      .json()
      .find((p: { id: number }) => p.id === p1);
    expect(afterEbay.platformCooldowns?.ebay).toBeUndefined();
    expect(afterEbay.platformCooldowns?.temu).toBeDefined();

    // Global reset clears all remaining per-platform cooldowns
    const resetAll = await env.app.inject({
      method: 'POST',
      url: '/api/proxies/reset-cooldowns',
      headers: adminWeb(),
      payload: {},
    });
    expect(resetAll.statusCode).toBe(200);
    expect(resetAll.json()).toEqual({ ok: true, resetCount: 1 });

    const afterAll = (await env.app.inject({ method: 'GET', url: '/api/proxies', headers: adminWeb() }))
      .json()
      .find((p: { id: number }) => p.id === p1);
    expect(afterAll.platformCooldowns).toEqual({});

    // Batch resume alias route works with optional platform filter
    const resumeRes = await env.app.inject({
      method: 'POST',
      url: '/api/scraper/batch/resume',
      headers: adminWeb(),
      payload: { platform: 'temu' },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json()).toMatchObject({ resumed: 0, status: { pausedPlatforms: [] } });
  });

  it('exposes boundProxyHealthy / boundProxyWarning on accounts and rotates cleanly across healthy logged-in accounts', async () => {
    await env.db.query('DELETE FROM platform_accounts');
    await env.db.query('DELETE FROM proxies');

    const badProxyId = await insertProxy({
      label: '本机住宅出口 (US)',
      proxyUrl: 'http://127.0.0.1:17891',
      country: 'US',
      status: 'error',
      lastError: 'ECONNREFUSED',
    });
    const goodProxyId = await insertProxy({
      label: 'US-Clean-01',
      proxyUrl: 'http://198.51.100.51:42051',
      country: 'US',
      status: 'idle',
    });
    // Put goodProxy into eBay-only cooldown -> healthy for Temu, unhealthy warning for eBay!
    await settleProxyHealth(env.db, goodProxyId, 'blocked', 'eBay 限流', 10, 'ebay');

    const accBad = await env.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: adminWeb(),
      payload: { platform: 'mercadolibre', site: 'MX', label: '美客多 · Alamin', proxyId: badProxyId },
    });
    const accGood = await env.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: adminWeb(),
      payload: { platform: 'mercadolibre', site: 'MX', label: '美客多 · CleanBackup', proxyId: goodProxyId },
    });
    const accEbay = await env.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: adminWeb(),
      payload: { platform: 'ebay', site: 'US', label: 'eBay · CoolingProxy', proxyId: goodProxyId },
    });
    expect(accBad.statusCode).toBe(201);
    expect(accGood.statusCode).toBe(201);
    expect(accEbay.statusCode).toBe(201);

    const accBadId = accBad.json().id as number;
    const accGoodId = accGood.json().id as number;
    const accEbayId = accEbay.json().id as number;

    await env.db.query(`UPDATE platform_accounts SET login_state = 'logged_in' WHERE id = ANY($1::int[])`, [
      [accBadId, accGoodId, accEbayId],
    ]);

    const listRes = await env.app.inject({ method: 'GET', url: '/api/accounts', headers: adminWeb() });
    expect(listRes.statusCode).toBe(200);
    const accounts = listRes.json() as Array<{
      id: number;
      boundProxyHealthy?: boolean;
      boundProxyWarning?: string | null;
    }>;

    const badRow = accounts.find((a) => a.id === accBadId)!;
    expect(badRow.boundProxyHealthy).toBe(false);
    expect(badRow.boundProxyWarning).toContain('本机住宅出口 (US)');

    // goodProxy is ONLY cooling on eBay, so Mercado Libre sees it as healthy while eBay sees a warning!
    const goodRow = accounts.find((a) => a.id === accGoodId)!;
    expect(goodRow.boundProxyHealthy).toBe(true);
    expect(goodRow.boundProxyWarning).toBeNull();

    const ebayRow = accounts.find((a) => a.id === accEbayId)!;
    expect(ebayRow.boundProxyHealthy).toBe(false);
    expect(ebayRow.boundProxyWarning).toContain('冷却中');

    // pickAccountForTrack prioritizes healthy-bound account first, then rotates via excludeAccountIds
    const pick1 = await pickAccountForTrack(env.db, {
      account_id: null,
      platform: 'mercadolibre',
      site: 'MX',
    });
    expect(pick1?.accountId).toBe(accGoodId);

    const pick2 = await pickAccountForTrack(env.db, {
      account_id: null,
      platform: 'mercadolibre',
      site: 'MX',
      excludeAccountIds: [accGoodId],
    });
    expect(pick2?.accountId).toBe(accBadId);
  });

  it('connects hubPost / directJsonPost directly despite NODE_USE_ENV_PROXY=1 + bogus HTTP_PROXY=socks5://127.0.0.1:1', async () => {
    const received: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
    const mockHub: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({
          url: req.url || '',
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, pong: true }));
      });
    });

    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockHub.address() as net.AddressInfo).port;

    // Allocate an unused closed port to assert clear ECONNREFUSED error reporting
    const closedSrv = net.createServer();
    await new Promise<void>((resolve) => closedSrv.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (closedSrv.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closedSrv.close(() => resolve()));

    const prevEnv = {
      NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
    };

    try {
      process.env.NODE_USE_ENV_PROXY = '1';
      process.env.HTTP_PROXY = 'socks5://127.0.0.1:1';
      process.env.HTTPS_PROXY = 'socks5://127.0.0.1:1';
      process.env.ALL_PROXY = 'socks5://127.0.0.1:1';

      const fakeCfg = {
        workerHubUrl: `http://127.0.0.1:${port}`,
        workerToken: 'srw_direct_test_token',
      } as StoredScraperConfig;

      const res = await hubPost<{ ok: boolean; pong: boolean }>(
        fakeCfg,
        '/api/worker/heartbeat',
        { workerId: 'w1', label: 'DirectTest' },
        5000,
      );
      expect(res).toEqual({ ok: true, pong: true });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        url: '/api/worker/heartbeat',
        auth: 'Bearer srw_direct_test_token',
        body: { workerId: 'w1', label: 'DirectTest' },
      });

      // Closed port surfaces ECONNREFUSED cleanly instead of opaque "fetch failed"
      await expect(
        directJsonPost(`http://127.0.0.1:${closedPort}/api/worker/heartbeat`, {
          body: {},
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise<void>((resolve) => mockHub.close(() => resolve()));
    }
  });
});
