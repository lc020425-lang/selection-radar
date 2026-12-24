import type { Observation } from '@radar/contracts';
import type { Browser, BrowserContext, Page } from 'patchright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetBrowserManagerForTest,
  closeManagedWindow,
  isHighRiskTemuShopUrl,
  registerManagedWindow,
  resolveCdpWsEndpoint,
  shouldUseTemuCdp,
} from '../src/scraper/browserManager';
import { mergeObservationWithPriority } from '../src/scraper/patchrightEngine';

function fakePage(url: string) {
  let closed = false;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const close = vi.fn(async () => {
    closed = true;
    for (const fn of listeners.get('close') ?? []) fn();
  });
  const page = {
    url: () => url,
    isClosed: () => closed,
    close,
    bringToFront: vi.fn(async () => undefined),
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
  };
  return page as unknown as Page & { close: ReturnType<typeof vi.fn> };
}

function makeObs(patch: Partial<Observation>): Observation {
  return {
    externalId: '607309799469069',
    depth: 'list',
    title: 'Sample Item',
    url: 'https://www.temu.com/goods.html?goods_id=607309799469069',
    image: null,
    price: { amount: 3.54, currency: 'USD' },
    listPrice: null,
    sold: null,
    recentSold: null,
    reviews: null,
    rating: null,
    stock: null,
    sponsored: false,
    listedAt: null,
    shop: null,
    categoryPath: null,
    badges: [],
    ext: {},
    position: { page: 1, index: 0 },
    ...patch,
  };
}

describe('Temu Option 1 + Option 2 (API priority merge & optional CDP attach)', () => {
  afterEach(() => {
    _resetBrowserManagerForTest();
  });

  it('matches high-risk Temu shop URLs and respects temuCdpScope', () => {
    expect(isHighRiskTemuShopUrl('https://www.temu.com/mall.html?_bg_fs=1&mall_id=634418225880637')).toBe(true);
    expect(isHighRiskTemuShopUrl('https://www.temu.com/home-kitchen-o3-36.html')).toBe(false);

    expect(
      shouldUseTemuCdp({ temuCdpEnabled: false, temuCdpScope: 'all_temu' }, 'temu', 'https://www.temu.com/mall.html?mall_id=1'),
    ).toBe(false);
    expect(
      shouldUseTemuCdp({ temuCdpEnabled: true, temuCdpScope: 'shop_only' }, 'temu', 'https://www.temu.com/mall.html?mall_id=1'),
    ).toBe(true);
    expect(
      shouldUseTemuCdp({ temuCdpEnabled: true, temuCdpScope: 'shop_only' }, 'temu', 'https://www.temu.com/home-kitchen-o3-36.html'),
    ).toBe(false);
    expect(
      shouldUseTemuCdp({ temuCdpEnabled: true, temuCdpScope: 'all_temu' }, 'temu', 'https://www.temu.com/home-kitchen-o3-36.html'),
    ).toBe(true);
    expect(
      shouldUseTemuCdp({ temuCdpEnabled: true, temuCdpScope: 'all_temu' }, 'amazon', 'https://www.amazon.com/Best-Sellers/zgbs'),
    ).toBe(false);
  });

  it('rejects non-loopback CDP endpoints and accepts local ws:// endpoints', async () => {
    await expect(resolveCdpWsEndpoint('http://192.168.1.20:9222')).rejects.toThrow(/回环地址/);
    await expect(resolveCdpWsEndpoint('http://example.com:9222')).rejects.toThrow(/回环地址/);
    const ok = await resolveCdpWsEndpoint('ws://127.0.0.1:9222/devtools/browser/test-id');
    expect(ok).toEqual({ wsUrl: 'ws://127.0.0.1:9222/devtools/browser/test-id', browserVersion: null });
  });

  it('safely detaches CDP-attached windows by closing ONLY the dedicated tab without closing context or killing Chrome', async () => {
    const userTab = fakePage('https://x.com/home');
    const scrapeTab = fakePage('https://www.temu.com/mall.html?mall_id=123');
    const contextClose = vi.fn(async () => undefined);
    const contextOn = vi.fn();
    const browserClose = vi.fn(async () => undefined);
    const killFn = vi.fn(async () => true);

    const fakeContext = {
      pages: () => [userTab, scrapeTab],
      close: contextClose,
      on: contextOn,
      browser: () => null,
    } as unknown as BrowserContext;
    const fakeBrowser = {
      close: browserClose,
      on: vi.fn(),
    } as unknown as Browser;

    const win = registerManagedWindow({
      kind: 'scrape',
      label: 'Temu Shop [CDP]',
      platform: 'temu',
      site: 'US',
      profileKey: 'cdp:http://127.0.0.1:9222',
      headless: false,
      context: fakeContext,
      browser: fakeBrowser,
      initialPage: scrapeTab,
      cdpAttached: true,
    });

    expect(win.pid).toBeNull();
    expect(win.getLivePage()).toBe(scrapeTab);
    // Must not hook unrelated context-level page creation events
    expect(contextOn).not.toHaveBeenCalled();

    await closeManagedWindow(win.windowId, { force: true, killFn });

    expect(scrapeTab.close).toHaveBeenCalledTimes(1);
    expect(userTab.close).not.toHaveBeenCalled();
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(contextClose).not.toHaveBeenCalled();
    expect(killFn).not.toHaveBeenCalled();
    expect(win.isClosed()).toBe(true);
  });

  it('preserves api > ssr > fiber > dom source priority and never lets DOM overwrite rich API fields', () => {
    const domItem = makeObs({
      shop: { id: null, name: null, sellerType: 'full_managed' },
      rating: null,
      reviews: null,
      sold: { value: 1100, precision: 'approx', capped: false, raw: '1.1K+ sold' },
      image: 'https://img.kwcdn.com/product/dom.jpg',
    });
    const apiItem = makeObs({
      shop: { id: '634418218510090', name: null, sellerType: 'full_managed' },
      rating: 4.6,
      reviews: 128,
      sold: { value: 1100, precision: 'approx', capped: false, raw: '1.1K+ sold' },
      image: null,
    });

    // 1) API arrives after DOM -> upgrades source to 'api', keeps DOM's image fallback, fills API's shop.id / rating / reviews
    const up = mergeObservationWithPriority(domItem, 'dom', apiItem, 'api');
    expect(up.source).toBe('api');
    expect(up.upgraded).toBe(true);
    expect(up.merged.shop).toEqual({ id: '634418218510090', name: null, sellerType: 'full_managed' });
    expect(up.merged.rating).toBe(4.6);
    expect(up.merged.reviews).toBe(128);
    expect(up.merged.image).toBe('https://img.kwcdn.com/product/dom.jpg');

    // 2) Trailing DOM arrives after API -> NEVER downgrades source or overwrites API's shop.id / rating / reviews
    const trailingDom = makeObs({
      shop: { id: null, name: null, sellerType: 'full_managed' },
      rating: null,
      reviews: null,
      image: 'https://img.kwcdn.com/product/trailing.jpg',
    });
    const kept = mergeObservationWithPriority(up.merged, 'api', trailingDom, 'dom');
    expect(kept.source).toBe('api');
    expect(kept.upgraded).toBe(false);
    expect(kept.merged.shop?.id).toBe('634418218510090');
    expect(kept.merged.rating).toBe(4.6);
    expect(kept.merged.reviews).toBe(128);
    expect(kept.merged.image).toBe('https://img.kwcdn.com/product/dom.jpg');
  });
});
