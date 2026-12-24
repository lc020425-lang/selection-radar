import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
const adminWeb = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  env = await setupTestEnv();
});

afterAll(async () => {
  await env?.close();
});

describe('Temu shop verification URL & Clean Viewer security guards', () => {
  it('exposes shopId and shopUrl on product list & detail even when shopName is absent (Temu list mall_id)', async () => {
    const tr = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminWeb(),
      payload: {
        platform: 'temu',
        site: 'CA',
        name: 'Temu 加拿大宠物榜',
        url: 'https://www.temu.com/ca/pet-supplies-o3-320.html',
      },
    });
    expect(tr.statusCode).toBe(201);
    const trackId = tr.json().id as number;

    const ing = await completeScrapeRun(
      env.db,
      {
        trackId,
        pages: 1,
        reason: 'list_exhausted',
        items: [
          obs('601099888777666', 1, 0, {
            title: 'Warm Pet Bed',
            url: 'https://www.temu.com/ca/warm-pet-bed-g-601099888777666.html',
            price: { amount: 14.99, currency: 'CAD' },
            shop: { id: '634418009988', name: null, sellerType: 'full_managed' },
          }),
        ],
      },
      env.config.timeZone,
    );
    expect(ing.accepted).toBe(1);

    const listRes = await env.app.inject({
      method: 'GET',
      url: '/api/products?platform=temu&site=CA',
      headers: adminWeb(),
    });
    expect(listRes.statusCode).toBe(200);
    const row = listRes.json().items[0];
    expect(row).toMatchObject({
      externalId: '601099888777666',
      site: 'CA',
      shopId: '634418009988',
      shopName: null,
      shopUrl: 'https://www.temu.com/ca/mall.html?mall_id=634418009988',
    });

    const detailRes = await env.app.inject({
      method: 'GET',
      url: `/api/products/${row.id}`,
      headers: adminWeb(),
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().product).toMatchObject({
      shopId: '634418009988',
      shopUrl: 'https://www.temu.com/ca/mall.html?mall_id=634418009988',
    });
  });

  it('blocks non-marketplace / internal SSRF URLs on /api/browser/open and allows cache reset', async () => {
    const ssrfAttempt = await env.app.inject({
      method: 'POST',
      url: '/api/browser/open',
      headers: adminWeb(),
      payload: { url: 'http://127.0.0.1:3380/api/health' },
    });
    expect(ssrfAttempt.statusCode).toBe(400);

    const unknownHost = await env.app.inject({
      method: 'POST',
      url: '/api/browser/open',
      headers: adminWeb(),
      payload: { url: 'https://www.example.com/item/123' },
    });
    expect(unknownHost.statusCode).toBe(400);

    const resetRes = await env.app.inject({
      method: 'POST',
      url: '/api/browser/reset',
      headers: adminWeb(),
      payload: { site: 'US' },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json()).toMatchObject({ ok: true, site: 'US' });
  });
});
