import { createServer, type Server } from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordGateEvent } from '../src/scraper/gateCenter';
import { executeTrackRun } from '../src/scraper/service';
import { connectViaSocks5, createLocalSocksBridge } from '../src/scraper/socksBridge';
import { setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
let mockGateway: Server;
let mockPort = 0;

const web = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });

const PAGE1_HTML = `<!doctype html><html><head><title>Women's Activewear | eBay</title></head><body>
  <h1>Women's Activewear</h1>
  <div class="su-card-container">
    <a href="https://www.ebay.com/itm/235426011944?itmmeta=xyz"><img src="https://i.ebayimg.com/a.webp" /></a>
    <a class="su-link su-item-card__title" href="https://www.ebay.com/itm/235426011944?itmmeta=xyz">Nike Fleece Crewneck Sweatshirt</a>
    <span class="su-item-card__price">US $50.00</span>
    <div class="su-card-container__attributes"><span>Free shipping</span><span>31 sold</span></div>
  </div>
  <div class="su-card-container">
    <a class="su-item-card__title" href="https://www.ebay.com/itm/336906583541?hash=item1">lululemon nulu leggings size 8</a>
    <span class="su-item-card__price">US $16.20</span>
    <div class="su-card-container__attributes"><span>18 sold</span></div>
  </div>
  <a class="pagination__next" href="https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355?_pgn=2">Next</a>
</body></html>`;

const PAGE2_HTML = `<!doctype html><html><head><title>Women's Activewear Page 2 | eBay</title></head><body>
  <h1>Women's Activewear</h1>
  <div class="su-card-container">
    <a class="su-item-card__title" href="https://www.ebay.com/itm/998877665544">Seamless Yoga Sports Bra Set</a>
    <span class="su-item-card__price">US $24.50</span>
    <div class="su-card-container__attributes"><span>142 sold</span></div>
  </div>
</body></html>`;

const requestedUrls: string[] = [];
const webhookBodies: unknown[] = [];

beforeAll(async () => {
  mockGateway = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/webhook') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          webhookBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          webhookBodies.push(null);
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/airport-sub') {
      res.setHeader(
        'subscription-userinfo',
        'upload=1073741824; download=4294967296; total=107374182400; expire=1893456000',
      );
      const lines = [
        'socks5://u1:p1@198.51.100.201:1080#%F0%9F%87%BA%F0%9F%87%B8%20%E7%BE%8E%E5%9B%BD%20%E5%8E%9F%E7%94%9F%E5%AE%B6%E5%AE%BD%20ISP%2001',
        'socks5://u2:p2@198.51.100.202:1080#%F0%9F%87%B2%F0%9F%87%BD%20%E5%A2%A8%E8%A5%BF%E5%93%A5%20IEPL%E4%B8%93%E7%BA%BF%2001',
        'socks5://u3:p3@198.51.100.203:1080#%F0%9F%87%AD%F0%9F%87%B0%20%E9%A6%99%E6%B8%AF%20BGP%2001',
        'socks5://u0:p0@127.0.0.1:1#%E5%89%A9%E4%BD%99%E6%B5%81%E9%87%8F%EF%BC%9A95GB',
      ].join('\n');
      res.end(Buffer.from(lines, 'utf8').toString('base64'));
      return;
    }
    const targetUrl = u.searchParams.get('url') || '';
    requestedUrls.push(targetUrl);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (targetUrl.includes('_pgn=2')) {
      res.end(PAGE2_HTML);
    } else {
      res.end(PAGE1_HTML);
    }
  });
  await new Promise<void>((resolve) => {
    mockGateway.listen(0, '127.0.0.1', () => {
      const addr = mockGateway.address();
      if (addr && typeof addr === 'object') mockPort = addr.port;
      resolve();
    });
  });

  env = await setupTestEnv();
});

afterAll(async () => {
  mockGateway?.close();
  await env?.close();
});

describe('BitBrowser-Free Pluggable Scraper Engine & Standalone Proxy Pool', () => {
  let usProxyId: number;

  it('manages standalone proxy pool CRUD with credential masking and overview counts', async () => {
    const createRes = await env.app.inject({
      method: 'POST',
      url: '/api/proxies',
      headers: web(),
      payload: {
        label: '住宅代理',
        country: 'us',
        proxyUrls: 'socks5://resuser:topsecret99@203.0.113.20:50101\n198.51.100.22:50102:mxuser:mxpass88',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created).toHaveLength(2);
    expect(created[0].label).toBe('住宅代理-1');
    expect(created[0].country).toBe('US');
    expect(created[0].maskedLabel).toBe('socks5://res***@203.0.113.20:50101');
    expect(JSON.stringify(created)).not.toContain('topsecret99');
    expect(JSON.stringify(created)).not.toContain('mxpass88');
    usProxyId = created[0].id;

    // Overview reflects ready proxy pool
    const ov = await env.app.inject({ method: 'GET', url: '/api/overview', headers: web() });
    expect(ov.statusCode).toBe(200);
    expect(ov.json().proxies).toMatchObject({ ready: 2, busy: 0, total: 2 });

    // Patch cooldown reset & disable/enable
    await env.db.query(`UPDATE proxies SET status = 'cooldown', cooldown_until = now() + interval '1 hour', health_score = 50 WHERE id = $1`, [
      usProxyId,
    ]);
    const patchRes = await env.app.inject({
      method: 'PATCH',
      url: `/api/proxies/${usProxyId}`,
      headers: web(),
      payload: { clearCooldown: true },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toMatchObject({ status: 'idle', cooldownUntil: null, healthScore: 80 });

    // Track can bind standalone proxyId or standalone proxyUrl WITHOUT bitProfileId!
    const trRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: web(),
      payload: {
        platform: 'ebay',
        name: 'eBay 免比特独立代理绑定测试',
        url: 'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355',
        proxyId: usProxyId,
        proxyUrl: '198.51.100.55:50101:solo:solosecret',
      },
    });
    expect(trRes.statusCode).toBe(201);
    expect(trRes.json()).toMatchObject({
      proxyId: usProxyId,
      proxyName: '住宅代理-1',
      hasCustomProxy: true,
      proxyLabel: 'socks5://sol***@198.51.100.55:50101',
    });
    expect(JSON.stringify(trRes.json())).not.toContain('solosecret');

    // Delete second proxy cleanly
    const delRes = await env.app.inject({ method: 'DELETE', url: `/api/proxies/${created[1].id}`, headers: web() });
    expect(delRes.statusCode).toBe(200);
  });

  it('switches to Commercial API engine, tests parsing via happy-dom, and executes multi-page scrape into PostgreSQL', async () => {
    const saveCfg = await env.app.inject({
      method: 'PUT',
      url: '/api/scraper/config',
      headers: web(),
      payload: {
        engine: 'commercial_api',
        apiProvider: 'custom_http',
        apiKey: 'comm_api_secret_123456',
        apiEndpoint: `http://127.0.0.1:${mockPort}/fetch?url={url}&country={country}`,
        renderJs: true,
        premiumProxy: true,
        maxConcurrency: 2,
      },
    });
    expect(saveCfg.statusCode).toBe(200);
    expect(saveCfg.json()).toMatchObject({
      engine: 'commercial_api',
      apiProvider: 'custom_http',
      apiConfigured: true,
      hasApiKey: true,
      apiKeyMasked: 'comm****3456',
    });
    expect(JSON.stringify(saveCfg.json())).not.toContain('comm_api_secret_123456');

    // Test endpoint parses live mock HTML via @radar/adapters
    const testRes = await env.app.inject({
      method: 'POST',
      url: '/api/scraper/test',
      headers: web(),
      payload: {
        testUrl: 'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355',
        country: 'US',
      },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json()).toMatchObject({ ok: true, engine: 'commercial_api', sampleCount: 2 });

    // Create a clean track and run full multi-page commercial API scrape -> PostgreSQL
    const tr = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: web(),
      payload: {
        platform: 'ebay',
        name: 'eBay 商业 API 多页采集测试',
        url: 'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355?rt=nc',
        targetCount: 10,
        maxPages: 3,
      },
    });
    const trackId = tr.json().id as number;

    const runRes = await executeTrackRun(env.db, {
      trackId,
      triggerSource: 'manual',
      timeZone: env.config.timeZone,
    });
    expect(runRes.ok).toBe(true);
    expect(runRes.accepted).toBe(3);

    const { rows } = await env.db.query<{ external_id: string; price_usd: number; sold_total: number }>(
      `SELECT external_id, price_usd::float, sold_total FROM products WHERE platform = 'ebay' ORDER BY external_id`,
    );
    expect(rows.map((r) => r.external_id)).toEqual(['235426011944', '336906583541', '998877665544']);
    expect(rows[0]).toMatchObject({ price_usd: 50, sold_total: 31 });
    expect(rows[2]).toMatchObject({ price_usd: 24.5, sold_total: 142 });
    expect(requestedUrls.some((u) => u.includes('_pgn=2'))).toBe(true);
  });

  it('completes RFC 1928/1929 SOCKS5 auth handshake when CONNECT reply arrives in a single TCP packet', async () => {
    const mockSocks = net.createServer((sock) => {
      let step = 0;
      sock.on('data', (chunk) => {
        if (step === 0) {
          step = 1;
          sock.write(Buffer.from([0x05, 0x02])); // require user/pass auth
        } else if (step === 1) {
          step = 2;
          sock.write(Buffer.from([0x01, 0x00])); // auth ok
        } else if (step === 2) {
          step = 3;
          // 10-byte IPv4 CONNECT reply in one single TCP chunk
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        } else {
          sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
        }
      });
    });
    await new Promise<void>((resolve) => mockSocks.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockSocks.address() as net.AddressInfo).port;
    try {
      const sock = await connectViaSocks5({ host: '127.0.0.1', port, username: 'u', password: 'p' }, 'example.com', 80, 3000);
      sock.write('PING');
      const reply = await new Promise<string>((resolve) => sock.once('data', (d) => resolve(d.toString('utf8'))));
      expect(reply).toBe('ECHO:PING');
      sock.destroy();

      const bridge = await createLocalSocksBridge(`socks5://u:p@127.0.0.1:${port}`);
      expect(bridge.localProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      await bridge.close();
    } finally {
      await new Promise<void>((resolve) => mockSocks.close(() => resolve()));
    }
  });

  it('supports Adaptive Governor config, 1-to-1 slot pool batch-init, gate snapshot archive, webhook alerts, and reset-ready', async () => {
    const publicWebhookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/test-governor-hook';

    // SSRF guard rejects loopback webhook URLs in scraper config
    const badCfg = await env.app.inject({
      method: 'PUT',
      url: '/api/scraper/config',
      headers: web(),
      payload: { gateWebhookUrl: `http://127.0.0.1:${mockPort}/webhook` },
    });
    expect(badCfg.statusCode).toBe(400);

    const cfgRes = await env.app.inject({
      method: 'PUT',
      url: '/api/scraper/config',
      headers: web(),
      payload: {
        governorEnabled: true,
        paceStartSec: 50,
        paceFloorSec: 18,
        paceCeilSec: 260,
        restAfterRuns: 3,
        circuitBreakOnGate: true,
        sessionWarmup: true,
        gateWebhookUrl: publicWebhookUrl,
      },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json()).toMatchObject({
      governorEnabled: true,
      paceStartSec: 50,
      paceFloorSec: 18,
      paceCeilSec: 260,
      restAfterRuns: 3,
      circuitBreakOnGate: true,
      sessionWarmup: true,
      gateWebhookUrl: publicWebhookUrl,
    });

    // Batch-init 3 Temu US account slots with 2 fixed SOCKS5 proxies
    const initRes = await env.app.inject({
      method: 'POST',
      url: '/api/accounts/batch-init',
      headers: web(),
      payload: {
        platform: 'temu',
        site: 'us',
        slotCount: 3,
        proxyUrls: 'socks5://slot1:secretA@198.51.100.81:50101\n198.51.100.82:50102:slot2:secretB',
      },
    });
    expect(initRes.statusCode).toBe(201);
    const initData = initRes.json();
    expect(initData).toMatchObject({ createdCount: 3, updatedCount: 0, proxyBoundCount: 2 });
    expect(initData.accounts).toHaveLength(3);
    expect(initData.accounts[0]).toMatchObject({
      label: 'TEMU-US-acc01',
      hasCustomProxy: true,
      govIntervalSec: 50,
      status: 'idle',
    });
    expect(JSON.stringify(initData)).not.toContain('secretA');
    expect(JSON.stringify(initData)).not.toContain('secretB');

    const slot1Id = initData.accounts[0].id as number;

    // Simulate a gate event with screenshot + public Feishu webhook alert + needs_human quarantine
    await env.db.query(
      `UPDATE platform_accounts SET status = 'needs_human', verify_count = 1, gov_interval_sec = 90, last_gate = 'verify' WHERE id = $1`,
      [slot1Id],
    );
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const capturedFeishu: string[] = [];
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === publicWebhookUrl) {
        capturedFeishu.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return origFetch(input, init);
    });
    let recorded: Awaited<ReturnType<typeof recordGateEvent>>;
    try {
      recorded = await recordGateEvent(env.db, {
        accountId: slot1Id,
        accountLabel: 'TEMU-US-acc01',
        platform: 'temu',
        site: 'US',
        gateType: 'system_busy',
        triggerUrl: 'https://www.temu.com/bgn_verification.html',
        pageTitle: 'Security Verification',
        message: 'Temu 返回「The system is busy. Please try again later」高频限流提示',
        jpegBuffer: fakeJpeg,
        webhookUrl: publicWebhookUrl,
      });
    } finally {
      fetchSpy.mockRestore();
    }
    expect(recorded.webhookSent).toBe(true);
    expect(recorded.screenshotUrl).toMatch(/^\/api\/scraper\/gate-shots\/gate_temu_system_busy_/);
    expect(capturedFeishu.length).toBeGreaterThanOrEqual(1);
    expect(capturedFeishu[0]).toContain('msg_type');

    // Gate events list & screenshot fetch
    const listRes = await env.app.inject({ method: 'GET', url: '/api/scraper/gate-events?platform=temu', headers: web() });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()[0]).toMatchObject({
      accountId: slot1Id,
      gateType: 'system_busy',
      resolvedAt: null,
    });

    const shotRes = await env.app.inject({ method: 'GET', url: recorded.screenshotUrl!, headers: web() });
    expect(shotRes.statusCode).toBe(200);
    expect(shotRes.headers['content-type']).toContain('image/jpeg');

    // Reset account ready clears needs_human and resolves linked gate events
    const resetRes = await env.app.inject({
      method: 'POST',
      url: `/api/accounts/${slot1Id}/reset-ready`,
      headers: web(),
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json()).toMatchObject({
      id: slot1Id,
      status: 'idle',
      govIntervalSec: 50,
      lastGate: null,
    });

    const afterReset = await env.app.inject({ method: 'GET', url: '/api/scraper/gate-events?platform=temu', headers: web() });
    expect(afterReset.json()[0].resolvedAt).not.toBeNull();

    // Resume paused endpoint works cleanly
    const resumeRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks/resume-paused',
      headers: web(),
      payload: { platform: 'temu' },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json()).toMatchObject({ resumed: 0 });
  });

  it('pulls airport subscription nodes, filters info pseudo-nodes, infers country & ISP tier, and lists subscription metadata', async () => {
    const prevMihomo = process.env.MIHOMO_BIN;
    process.env.MIHOMO_BIN = '__nonexistent_for_direct_fallback_test__';
    try {
      // Force fallback only if system paths also ignored: test standard URI subscription parsing when mihomo is bypassed or direct
      const subRes = await env.app.inject({
        method: 'POST',
        url: '/api/proxies/subscriptions',
        headers: web(),
        payload: {
          name: '测试专线机场',
          url: `http://127.0.0.1:${mockPort}/airport-sub`,
          autoRefreshHours: 12,
          probeAfterSync: false,
        },
      });
      expect(subRes.statusCode).toBe(201);
      const body = subRes.json();
      expect(body.added).toBe(3);
      expect(body.subscription).toMatchObject({
        name: '测试专线机场',
        nodeCount: 3,
        trafficUsedGb: 5,
        trafficTotalGb: 100,
      });

      const proxiesRes = await env.app.inject({ method: 'GET', url: '/api/proxies', headers: web() });
      const subProxies = proxiesRes.json().filter((p: { subscriptionName?: string }) => p.subscriptionName === '测试专线机场');
      expect(subProxies).toHaveLength(3);

      const usNode = subProxies.find((p: { country: string }) => p.country === 'US');
      const mxNode = subProxies.find((p: { country: string }) => p.country === 'MX');
      const hkNode = subProxies.find((p: { country: string }) => p.country === 'HK');
      expect(usNode).toMatchObject({ country: 'US', qualityTier: 'residential' });
      expect(mxNode).toMatchObject({ country: 'MX', qualityTier: 'iepl' });
      expect(hkNode).toMatchObject({ country: 'HK', qualityTier: 'iepl' });

      const delSub = await env.app.inject({
        method: 'DELETE',
        url: `/api/proxies/subscriptions/${body.subscription.id}`,
        headers: web(),
      });
      expect(delSub.statusCode).toBe(200);
    } finally {
      if (prevMihomo === undefined) delete process.env.MIHOMO_BIN;
      else process.env.MIHOMO_BIN = prevMihomo;
    }
  });

  it('supports Cloud Hub remote_worker dispatch, heartbeat, lease, live batch progress, token rotation, and finish ingest', async () => {
    const cfgGet = await env.app.inject({ method: 'GET', url: '/api/scraper/config', headers: web() });
    expect(cfgGet.statusCode).toBe(200);
    const initialHubToken = cfgGet.json().hubWorkerToken as string;
    expect(initialHubToken).toMatch(/^srw_/);

    // Rotate hub worker token and ensure old token stops working
    const rot = await env.app.inject({
      method: 'PUT',
      url: '/api/scraper/config',
      headers: web(),
      payload: { engine: 'remote_worker', rotateHubWorkerToken: true },
    });
    expect(rot.statusCode).toBe(200);
    const hubToken = rot.json().hubWorkerToken as string;
    expect(hubToken).toMatch(/^srw_/);
    expect(hubToken).not.toBe(initialHubToken);

    const oldReject = await env.app.inject({
      method: 'POST',
      url: '/api/worker/heartbeat',
      headers: { authorization: `Bearer ${initialHubToken}`, 'x-radar-client': 'worker' },
      payload: { workerId: 'old', label: 'old', hostname: 'x', platformOs: 'win32' },
    });
    expect(oldReject.statusCode).toBe(401);

    const tr = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: web(),
      payload: {
        platform: 'amazon',
        name: 'Amazon 远程采集机联调测试榜',
        url: 'https://www.amazon.com/gp/bestsellers/hi/495224',
        targetCount: 20,
        maxPages: 1,
      },
    });
    const trackId = tr.json().id as number;

    // Trigger on Hub -> enters remote priority queue
    const trig = await env.app.inject({ method: 'POST', url: `/api/tracks/${trackId}/run-now`, headers: web() });
    expect(trig.json()).toMatchObject({ ok: true, engine: 'remote_worker' });

    const workerHeaders = { authorization: `Bearer ${hubToken}`, 'x-radar-client': 'worker' };

    // Worker sends heartbeat
    const hb = await env.app.inject({
      method: 'POST',
      url: '/api/worker/heartbeat',
      headers: workerHeaders,
      payload: {
        workerId: 'win-test-01',
        label: '主力Windows采集机',
        hostname: 'WIN-DESK',
        platformOs: 'win32',
        activeRuns: 0,
        accountCount: 4,
        proxyCount: 2,
      },
    });
    expect(hb.statusCode).toBe(200);
    expect(hb.json().workers[0]).toMatchObject({ label: '主力Windows采集机', online: true });

    // Worker leases task
    const lease = await env.app.inject({
      method: 'POST',
      url: '/api/worker/lease',
      headers: workerHeaders,
      payload: { workerId: 'win-test-01', workerLabel: '主力Windows采集机', busyPlatforms: [] },
    });
    expect(lease.statusCode).toBe(200);
    expect(lease.json()).toMatchObject({ leased: true, track: { id: trackId, platform: 'amazon' } });
    const runId = lease.json().runId as string;

    // Worker streams live progress + batch items
    const prog = await env.app.inject({
      method: 'POST',
      url: '/api/worker/progress',
      headers: workerHeaders,
      payload: {
        runId,
        state: 'collecting',
        page: 1,
        scrolls: 1,
        observed: 1,
        message: '采集机实时回传新增 1 条商品…',
        recentItems: [{ id: 'B0TEST9999', title: 'LED Pendant Ceiling Light', price: 'USD 39.99' }],
        batchItems: {
          platform: 'amazon',
          site: 'US',
          source: 'dom',
          pageUrl: 'https://www.amazon.com/gp/bestsellers/hi/495224',
          items: [
            {
              externalId: 'B0TEST9999',
              title: 'LED Pendant Ceiling Light',
              url: 'https://www.amazon.com/dp/B0TEST9999',
              image: 'https://m.media-amazon.com/images/I/71test.jpg',
              price: { amount: 39.99, currency: 'USD' },
              listPrice: null,
              sold: null,
              recentSold: null,
              reviews: 128,
              rating: 4.7,
              stock: null,
              sponsored: false,
              position: { page: 1, index: 0 },
              depth: 'list',
              listedAt: null,
              shop: null,
              categoryPath: null,
              badges: ['#1 Best Seller'],
              ext: {},
            },
          ],
        },
      },
    });
    expect(prog.statusCode).toBe(200);
    expect(prog.json()).toMatchObject({ ok: true, cancelRequested: false });

    // Worker finishes run
    const fin = await env.app.inject({
      method: 'POST',
      url: '/api/worker/finish',
      headers: workerHeaders,
      payload: {
        runId,
        trackId,
        platform: 'amazon',
        site: 'US',
        source: 'dom',
        pageUrl: 'https://www.amazon.com/gp/bestsellers/hi/495224',
        pages: 1,
        reason: 'list_exhausted',
        message: null,
        remainingItems: [],
        workerNodeSummary: '采集机「主力Windows采集机」 · US 住宅代理',
      },
    });
    expect(fin.statusCode).toBe(200);
    expect(fin.json()).toMatchObject({ ok: true, accepted: 1 });
  });
});
