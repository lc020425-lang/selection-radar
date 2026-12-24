import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;

const adminHeaders = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  env = await setupTestEnv();
});

afterAll(async () => {
  await env?.close();
});

describe('4-platform competitor store tracking & multi-tenant store radar', () => {
  let ebayShopTrackId: number;

  it('creates normalized shop tracks across all 4 platforms from bare IDs or storefront URLs', async () => {
    const ebayRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminHeaders(),
      payload: {
        kind: 'shop',
        platform: 'ebay',
        name: 'Anker Direct eBay',
        url: 'ankerdirect',
        targetCount: 100,
      },
    });
    expect(ebayRes.statusCode).toBe(201);
    expect(ebayRes.json()).toMatchObject({
      kind: 'shop',
      platform: 'ebay',
      site: 'US',
      shopKey: 'ankerdirect',
      url: 'https://www.ebay.com/sch/i.html?_ssn=ankerdirect',
    });
    ebayShopTrackId = ebayRes.json().id;

    const wmRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminHeaders(),
      payload: {
        kind: 'shop',
        platform: 'walmart',
        name: 'Walmart Top Pet Seller',
        url: 'https://www.walmart.com/global/seller/101087381',
      },
    });
    expect(wmRes.statusCode).toBe(201);
    expect(wmRes.json()).toMatchObject({
      kind: 'shop',
      platform: 'walmart',
      shopKey: '101087381',
      url: 'https://www.walmart.com/seller/101087381',
    });

    const mlRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminHeaders(),
      payload: {
        kind: 'shop',
        platform: 'mercadolibre',
        name: 'Anker Oficial MX',
        url: 'https://tienda.mercadolibre.com.mx/anker',
      },
    });
    expect(mlRes.statusCode).toBe(201);
    expect(mlRes.json()).toMatchObject({
      kind: 'shop',
      platform: 'mercadolibre',
      site: 'MX',
      shopKey: 'anker',
      url: 'https://listado.mercadolibre.com.mx/_Tienda_anker',
    });

    const temuRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminHeaders(),
      payload: {
        kind: 'shop',
        platform: 'temu',
        name: 'Temu Home Gadget Mall',
        url: '634418219283',
      },
    });
    expect(temuRes.statusCode).toBe(201);
    expect(temuRes.json()).toMatchObject({
      kind: 'shop',
      platform: 'temu',
      site: 'US',
      shopKey: '634418219283',
      url: 'https://www.temu.com/mall.html?mall_id=634418219283',
    });
  });

  it('auto-attributes scraped store items to the shop track even when item.shop is null and aggregates /api/shops', async () => {
    const ing = await completeScrapeRun(
      env.db,
      {
        trackId: ebayShopTrackId,
        reason: 'list_exhausted',
        pages: 1,
        items: [
          obs('EBAY-ANKER-1', 1, 0, {
            title: 'Anker 100W USB-C Charger',
            price: { amount: 45.99, currency: 'USD' },
            sold: { value: 680, precision: 'exact', capped: false, raw: '680 sold' },
            rating: 4.9,
            reviews: 120,
            shop: null,
          }),
          obs('EBAY-ANKER-2', 1, 1, {
            title: 'Anker MagGo Wireless Pad',
            price: { amount: 25.99, currency: 'USD' },
            sold: { value: 210, precision: 'exact', capped: false, raw: '210 sold' },
            rating: 4.7,
            reviews: 45,
            shop: null,
          }),
        ],
      },
      env.config.timeZone,
    );
    expect(ing.accepted).toBe(2);

    const shopsRes = await env.app.inject({
      method: 'GET',
      url: '/api/shops',
      headers: adminHeaders(),
    });
    expect(shopsRes.statusCode).toBe(200);
    const body = shopsRes.json();
    expect(body.tracked).toHaveLength(4);
    const ankerShop = body.tracked.find((s: { trackId: number }) => s.trackId === ebayShopTrackId);
    expect(ankerShop).toMatchObject({
      platform: 'ebay',
      name: 'Anker Direct eBay',
      shopKey: 'ankerdirect',
      productCount: 2,
      newCount7d: 2,
      totalSold: 890,
      minPriceUsd: 25.99,
      maxPriceUsd: 45.99,
      avgRating: 4.8,
      lastRunStatus: 'succeeded',
    });
    expect(ankerShop.previewItems).toHaveLength(2);
    expect(body.discovered.some((d: { shopName: string }) => d.shopName === 'Anker Direct eBay')).toBe(true);
  });

  it('allows regular users to view /api/shops and filter store products while blocking shop creation', async () => {
    const createUserRes = await env.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminHeaders(),
      payload: { username: 'viewer1', password: ' viewerPass123 '.trim(), role: 'user' },
    });
    expect(createUserRes.statusCode).toBe(201);

    const loginRes = await env.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'viewer1', password: 'viewerPass123' },
    });
    expect(loginRes.statusCode).toBe(200);
    const userCookie = loginRes.headers['set-cookie'] as string;
    const userHeaders = { cookie: userCookie.split(';')[0]!, 'x-radar-client': 'web' };

    const userShops = await env.app.inject({ method: 'GET', url: '/api/shops', headers: userHeaders });
    expect(userShops.statusCode).toBe(200);
    expect(userShops.json().tracked).toHaveLength(4);

    const storeProds = await env.app.inject({
      method: 'GET',
      url: `/api/products?shopName=${encodeURIComponent('Anker Direct eBay')}`,
      headers: userHeaders,
    });
    expect(storeProds.statusCode).toBe(200);
    expect(storeProds.json().total).toBe(2);

    const forbiddenCreate = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: userHeaders,
      payload: { kind: 'shop', platform: 'ebay', name: 'Hack', url: 'ankerdirect' },
    });
    expect(forbiddenCreate.statusCode).toBe(403);
  });
});
