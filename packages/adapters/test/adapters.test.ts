import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import {
  buildMercadoLibreFallbackCbtUrl,
  isMercadoLibreInternationalUrl,
  observationSchema,
  stripMercadoLibreClientFlags,
  toggleMercadoLibreInternationalUrl,
} from '@radar/contracts';
import { ADAPTERS, adapterForUrl, buildContext, detectRisk, mercadoLibreId, mercadoLibreSite, normalizeShopInputUrl, temuProductUrl, temuSite } from '../src';

function page(url: string, html: string) {
  const win = new Window({ url });
  win.document.write(html);
  const u = new URL(url);
  const adapter = adapterForUrl(u)!;
  const ctx = buildContext(adapter, u, win.document as unknown as Document, win as unknown as globalThis.Window);
  return { win, adapter, ctx };
}

function expectValid(items: unknown[]) {
  for (const item of items) expect(observationSchema.safeParse(item).success, JSON.stringify(item)).toBe(true);
}

describe('adapter registry', () => {
  it('matches hosts', () => {
    expect(adapterForUrl(new URL('https://www.temu.com/kr-en/x.html'))?.platform).toBe('temu');
    expect(adapterForUrl(new URL('https://www.walmart.com/browse/pets/5440'))?.platform).toBe('walmart');
    expect(adapterForUrl(new URL('https://www.ebay.co.uk/sch/i.html'))?.platform).toBe('ebay');
    expect(adapterForUrl(new URL('https://listado.mercadolibre.com.mx/mascotas'))?.platform).toBe('mercadolibre');
    expect(adapterForUrl(new URL('https://lista.mercadolivre.com.br/pet-shop'))?.platform).toBe('mercadolibre');
    expect(adapterForUrl(new URL('https://www.amazon.com/Best-Sellers/zgbs'))?.platform).toBe('amazon');
    expect(adapterForUrl(new URL('https://www.amazon.co.uk/dp/B0BDF8CVBN'))?.platform).toBe('amazon');
    expect(adapterForUrl(new URL('https://www.etsy.com/'))).toBeNull();
  });
});

describe('temu', () => {
  it('derives the site from the locale path and never invents unknown regions', () => {
    expect(temuSite(new URL('https://www.temu.com/us-zh-Hans/pet-supplies-o3-320.html'))).toBe('US');
    expect(temuSite(new URL('https://www.temu.com/kr-en/abc.html'))).toBe('KR');
    expect(temuSite(new URL('https://www.temu.com/uk/abc.html'))).toBe('GB');
    expect(temuSite(new URL('https://www.temu.com/ul/abc.html'))).toBe('US');
  });

  it('builds canonical product links and preserves non-US locale prefixes on root-relative candidates', () => {
    const base = new URL('https://www.temu.com/kr-en/list.html');
    expect(temuProductUrl('601099512345678', base, '/kr-en/cat-toy-g-601099512345678.html?_x=1')).toBe(
      'https://www.temu.com/kr-en/cat-toy-g-601099512345678.html',
    );
    expect(temuProductUrl('601099512345678', new URL('https://www.temu.com/ca/best-sellers.html'), '/goods.html?goods_id=601099512345678&_bg_fs=1')).toBe(
      'https://www.temu.com/ca/goods.html?goods_id=601099512345678',
    );
    expect(temuProductUrl('601099512345678', base, 'https://evil.example/g-601099512345678.html')).toBe(
      'https://www.temu.com/kr-en/goods.html?goods_id=601099512345678',
    );
  });

  it('parses API goods with the page currency instead of guessing units', () => {
    const { adapter, ctx } = page('https://www.temu.com/kr-en/pet-o3-1.html', '<html lang="en-KR"><body></body></html>');
    const json = {
      result: {
        data: {
          goods_list: [
            {
              goods_id: '601099512345678',
              title: 'Cat Toy Ball',
              price_info: { price: 34900, currency: 'KRW', price_text: null },
              sales_tip: '1.2만+ sold',
              comment: { commentNumTips: '1,234', goodsScore: 4.7 },
              mall_id: 9988,
            },
            {
              goodsId: '601099500000001',
              title: 'Pet Bowl',
              priceInfo: { price: 399, priceStr: '₩3,990' },
              salesTip: '100K+ sold',
              tagsInfo: { adTags: [{ text: 'Ad' }] },
            },
          ],
        },
      },
    };
    const res = adapter.fromNetwork('https://www.temu.com/api/poppy/v1/search', json, ctx)!;
    expect(res.source).toBe('api');
    expectValid(res.items);
    const [a, b] = res.items;
    expect(a!.price).toEqual({ amount: 34900, currency: 'KRW' });
    expect(a!.sold).toMatchObject({ value: 12000, precision: 'approx', capped: false });
    expect(a!.reviews).toBe(1234);
    expect(a!.position).toBeNull();
    expect(b!.price).toEqual({ amount: 3990, currency: 'KRW' });
    expect(b!.sold).toMatchObject({ value: 100000, capped: true });
    expect(b!.sponsored).toBe(true);
  });

  it('extracts 2026 /api/poppy/v1/opt snake_case ratings, reviews, sales_tip_text_list, and mall_id', () => {
    const { adapter, ctx } = page('https://www.temu.com/home-kitchen-o3-36.html', '<html><body></body></html>');
    const optUrl = 'https://www.temu.com/api/poppy/v1/opt?scene=opt';
    expect(adapter.wantsResponse(optUrl)).toBe(true);
    const json = {
      result: {
        data: {
          goods_list: [
            {
              goods_id: 607309799469069,
              title: 'Festive Party Hanging Ornaments',
              thumb_url: 'https://img.kwcdn.com/product/ornament.jpg',
              link_url: 'festive-ornaments-g-607309799469069.html',
              mall_id: 634418218510090,
              price_info: {
                price: 354,
                currency: 'USD',
                price_text: ['$', '3.54', ''],
                price_str: '$3.54',
              },
              sales_tip_text_list: [{ text: '1.1K+ sold' }],
              comment: { goods_score: 4.6, comment_num_tips: '128' },
            },
          ],
        },
      },
    };
    const res = adapter.fromNetwork(optUrl, json, ctx)!;
    expect(res.source).toBe('api');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '607309799469069',
      price: { amount: 3.54, currency: 'USD' },
      sold: { value: 1100, precision: 'approx' },
      rating: 4.6,
      reviews: 128,
      shop: { id: '634418218510090', name: null, sellerType: 'full_managed' },
    });
  });

  it('extracts brace-balanced SSR window.rawData even when strings contain }; and ignores recommend lists', () => {
    const rawObj = {
      store: {
        recommendGoodsList: [
          { goods_id: '601999999999991', title: 'Rec 1' },
          { goods_id: '601999999999992', title: 'Rec 2' },
          { goods_id: '601999999999993', title: 'Rec 3' },
        ],
        optTabData: {
          items: [
            { goods_id: '601888888888881', title: 'Tray {set}; 3pcs', price_info: { price: 999, currency: 'USD' }, mall_id: '63441800001' },
            { goods_id: '601888888888882', title: 'Kitchen Mat', price_info: { price: 1299, currency: 'USD' }, mall_id: '63441800002' },
            { goods_id: '601888888888883', title: 'Spice Rack', price_info: { price: 1599, currency: 'USD' }, mall_id: '63441800003' },
          ],
        },
      },
    };
    const html = `<script>window.rawData = ${JSON.stringify(rawObj)}; window.__other = 1;</script>`;
    const { adapter, ctx } = page('https://www.temu.com/home-kitchen-o3-36.html', html);
    const res = adapter.fromPage(ctx)!;
    expect(res.source).toBe('ssr');
    expectValid(res.items);
    expect(res.items.map((x) => x.externalId)).toEqual(['601888888888881', '601888888888882', '601888888888883']);
    expect(res.items[0]!.shop?.id).toBe('63441800001');
  });

  it('reads the rendered list from React Fiber with positions', () => {
    const { win, adapter, ctx } = page('https://www.temu.com/pet-o3-1.html', '<div class="js-category-goodsList"><div>x</div></div>');
    const el = win.document.querySelector('.js-category-goodsList') as unknown as Record<string, unknown>;
    el['__reactFiber$abc'] = {
      memoizedProps: {},
      return: {
        memoizedProps: {
          goodsList: [
            { data: { goodsId: '601000000000001', title: 'First', priceInfo: { priceStr: '$7.49' }, salesTip: '2.3K+ sold' } },
            { data: { goodsId: 'bad' } },
            { data: { goodsId: '601000000000002', title: 'Second', priceInfo: { price: 1299, currency: 'USD' } } },
          ],
        },
      },
    };
    const res = adapter.fromPage(ctx)!;
    expect(res.source).toBe('fiber');
    expectValid(res.items);
    expect(res.items.map((i) => [i.externalId, i.position?.index])).toEqual([
      ['601000000000001', 0],
      ['601000000000002', 2],
    ]);
    expect(res.items[1]!.price).toEqual({ amount: 12.99, currency: 'USD' });
  });

  it('detects verification pages and status=5 fake sold-out soft blocks without false positives', () => {
    const { adapter, ctx } = page('https://www.temu.com/bgn_verification.html', '<title>Temu</title>');
    expect(detectRisk(adapter, ctx.url, ctx.doc, [])).toMatch(/Temu/);

    const fakeSoldOutHtml = `<script>window.rawData = {"store":{"goods":{"goodsId":"601099512345678","goodsName":"Hoodie","status":5}}};</script>`;
    const softBlocked = page('https://www.temu.com/mens-hoodie-g-601099512345678.html', fakeSoldOutHtml);
    expect(detectRisk(softBlocked.adapter, softBlocked.ctx.url, softBlocked.ctx.doc, [])).toMatch(/status=5/);
    expect(softBlocked.adapter.fromPage(softBlocked.ctx)).toBeNull();

    const normalDetailHtml = `<script>window.rawData = {"store":{"goods":{"goodsId":"601099512345678","goodsName":"Hoodie","status":1,"minOnSalePrice":1299,"currency":"USD"}}};</script>`;
    const normalPage = page('https://www.temu.com/mens-hoodie-g-601099512345678.html', normalDetailHtml);
    expect(detectRisk(normalPage.adapter, normalPage.ctx.url, normalPage.ctx.doc, [])).toBeNull();
  });
});

describe('walmart', () => {
  const nextData = {
    props: {
      pageProps: {
        initialData: {
          searchResult: {
            itemStacks: [
              { itemsV2: [{ usItemId: '111', name: 'Carousel item' }] },
              {
                itemsV2: [
                  {
                    usItemId: '5001', name: 'Dog Bed', canonicalUrl: '/ip/Dog-Bed/5001?athbdg=1',
                    priceInfo: { currentPrice: { price: 24.97 }, wasPrice: { priceString: '$39.99' } },
                    numberOfReviews: 812, averageRating: 4.4, sellerName: 'Walmart.com', isSponsoredFlag: true,
                    badges: { flags: [{ text: 'Best seller' }], tags: [{ text: '100+ bought since yesterday' }] },
                  },
                  { __typename: 'TileTakeOverProductPlaceholder' },
                  {
                    usItemId: '5002', name: 'Cat Tree', priceInfo: { currentPrice: { priceString: '$59.00' } },
                    sellerName: 'PetCo LLC', fulfillmentBadge: 'FULFILLED_BY_WALMART',
                    badges: { tags: [{ text: 'In 300+ people\'s carts' }] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };

  it('uses the largest item stack as the main list, with page-relative positions', () => {
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`;
    const { adapter, ctx } = page('https://www.walmart.com/browse/pets/5440?page=3', html);
    const res = adapter.fromPage(ctx)!;
    expect(res.source).toBe('ssr');
    expectValid(res.items);
    expect(res.items.map((i) => i.externalId)).toEqual(['5001', '5002']);
    const [bed, tree] = res.items;
    expect(bed!.position).toEqual({ page: 3, index: 0 });
    expect(tree!.position).toEqual({ page: 3, index: 1 });
    expect(bed!.price).toEqual({ amount: 24.97, currency: 'USD' });
    expect(bed!.listPrice).toEqual({ amount: 39.99, currency: 'USD' });
    expect(bed!.sold).toBeNull();
    expect(bed!.recentSold).toMatchObject({ value: 100, precision: 'approx', days: 1 });
    expect(bed!.shop?.sellerType).toBe('platform');
    expect(bed!.sponsored).toBe(true);
    expect(bed!.url).toBe('https://www.walmart.com/ip/Dog-Bed/5001');
    expect(tree!.shop?.sellerType).toBe('fulfilled');
    expect(tree!.ext.inCarts).toBe(300);
  });

  it('builds page URLs', () => {
    expect(ADAPTERS.walmart.pageUrl(new URL('https://www.walmart.com/browse/pets/5440?page=2#x'), 3)).toBe(
      'https://www.walmart.com/browse/pets/5440?page=3',
    );
  });
});

describe('ebay', () => {
  const html = `
    <ul class="srp-results">
      <li class="s-item"><a class="s-item__link" href="https://www.ebay.com/itm/123456">x</a><div class="s-item__title">Shop on eBay</div></li>
      <li class="s-item">
        <a class="s-item__link" href="https://www.ebay.com/itm/Dog-Harness/256789012345?hash=abc">link</a>
        <div class="s-item__title"><span>New Listing</span>Dog Harness Medium</div>
        <span class="s-item__price">$12.99</span>
        <span>Buy It Now</span><span>1,243 sold</span><span>85 watching</span>
      </li>
      <li class="s-item">
        <a class="s-item__link" href="https://www.ebay.com/itm/256789000000">link</a>
        <div class="s-item__title">Vintage Collar</div>
        <span class="s-item__price">$5.00</span><span>3 bids</span>
      </li>
      <li class="s-item">
        <a class="s-item__link" href="https://www.ebay.com/itm/256789111111">link</a>
        <div class="s-item__title">Cat Bowl</div>
        <span class="s-item__price">$7.50</span><span>28+ sold</span><span>Sponsored</span>
      </li>
    </ul>`;

  it('skips placeholders and auction-only listings but keeps positions aligned with the page', () => {
    const { adapter, ctx } = page('https://www.ebay.com/sch/i.html?_sacat=1281&_pgn=2', html);
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items.map((i) => [i.externalId, i.position])).toEqual([
      ['256789012345', { page: 2, index: 0 }],
      ['256789111111', { page: 2, index: 2 }],
    ]);
    expect(res.items[0]).toMatchObject({
      title: 'Dog Harness Medium',
      price: { amount: 12.99, currency: 'USD' },
      sold: { value: 1243, precision: 'exact' },
      ext: { watchers: 85 },
    });
    expect(res.items[1]).toMatchObject({ sold: { value: 28, precision: 'approx' }, sponsored: true });
  });

  it('uses the site currency on international sites', () => {
    const { adapter, ctx } = page(
      'https://www.ebay.co.uk/sch/i.html?_nkw=dog',
      '<ul class="srp-results"><li class="s-item"><a class="s-item__link" href="https://www.ebay.co.uk/itm/256789222222">l</a><div class="s-item__title">Lead</div><span class="s-item__price">£4.20</span></li></ul>',
    );
    expect(ctx.site).toBe('GB');
    expect(adapter.fromPage(ctx)!.items[0]!.price).toEqual({ amount: 4.2, currency: 'GBP' });
  });

  it('extracts detail zone on /itm/ pages', () => {
    const { adapter, ctx } = page(
      'https://www.ebay.com/itm/256789012345',
      '<main><h1 class="x-item-title__mainTitle">Reflective Dog Harness</h1><div class="x-price-primary">$14.99</div><div class="d-quantity__availability">5 available / 312 sold</div></main>',
    );
    const res = adapter.fromPage(ctx)!;
    expect(res.zone).toBe('detail');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '256789012345',
      depth: 'detail',
      price: { amount: 14.99, currency: 'USD' },
      sold: { value: 312, precision: 'exact' },
      stock: 5,
    });
  });

  it('extracts new su-card-container browse pages and pagination__next links', () => {
    const suHtml = `
      <h1>Women's Activewear</h1>
      <div class="su-card-container">
        <a href="https://www.ebay.com/itm/235426011944?itmmeta=xyz"><img src="https://i.ebayimg.com/a.webp" /></a>
        <a class="su-link su-item-card__title" href="https://www.ebay.com/itm/235426011944?itmmeta=xyz">Nike Fleece Crewneck Sweatshirt</a>
        <span class="su-item-card__price">US $50.00</span>
        <div class="su-card-container__attributes"><span>or Best Offer</span><span>Free shipping</span><span>31 sold</span></div>
      </div>
      <div class="su-card-container">
        <a class="su-item-card__title" href="https://www.ebay.com/itm/336906583541?hash=item1">lululemon nulu leggings size 8</a>
        <span class="su-item-card__price">US $16.20</span>
        <div class="su-card-container__attributes">or Best Offer $5.98 shipping</div>
      </div>
      <a class="pagination__next" href="https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355?_pgn=2&rt=nc">Next</a>`;
    const { adapter, ctx } = page('https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355', suHtml);
    const res = adapter.fromPage(ctx)!;
    expect(res.zone).toBe('list');
    expectValid(res.items);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({
      externalId: '235426011944',
      url: 'https://www.ebay.com/itm/235426011944',
      price: { amount: 50, currency: 'USD' },
      sold: { value: 31, precision: 'exact' },
      categoryPath: "Women's Activewear",
      position: { page: 1, index: 0 },
    });
    expect(res.items[0]!.badges).toEqual(expect.arrayContaining(['Best Offer', 'Free shipping']));
    expect(adapter.findNextPageUrl!(ctx.doc, ctx.url)).toBe(
      'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355?_pgn=2&rt=nc',
    );
  });
});

describe('walmart detail & adapter metadata', () => {
  it('extracts detail zone on /ip/ pages and exposes isolated matchPatterns', () => {
    const detailData = {
      props: {
        pageProps: {
          initialData: {
            data: {
              product: {
                usItemId: '500100200',
                name: 'Orthopedic Dog Bed',
                priceInfo: { currentPrice: { price: 29.99 } },
                sellerName: 'PetCo',
                category: { path: [{ name: 'Pets' }, { name: 'Dogs' }, { name: 'Beds' }] },
              },
              reviews: { totalReviewCount: 420, averageOverallRating: 4.6 },
            },
          },
        },
      },
    };
    const { adapter, ctx } = page(
      'https://www.walmart.com/ip/Orthopedic-Dog-Bed/500100200',
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(detailData)}</script>`,
    );
    const res = adapter.fromPage(ctx)!;
    expect(res.zone).toBe('detail');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '500100200',
      depth: 'detail',
      reviews: 420,
      rating: 4.6,
      categoryPath: 'Pets > Dogs > Beds',
    });
    expect(ADAPTERS.temu.matchPatterns).toEqual(['*://*.temu.com/*']);
    expect(ADAPTERS.walmart.matchPatterns).toEqual(['*://*.walmart.com/*']);
  });

  it('extracts rich Temu & Walmart DOM cards when SSR/Fiber is absent', () => {
    const temuDom = `
      <div>
        <div data-tooltip="goodContainer-601099888888888">
          <span data-tooltip="goodName-601099888888888" data-tooltip-title="Full Tooltip Dog Chew Toy Indestructible">Short Title...</span>
          <a href="/dog-chew-toy-g-601099888888888.html"><img src="https://img.kwcdn.com/product/1.jpg" /></a>
          <div aria-label="$5.19">$5.19</div>
          <span>Original price$12.99</span>
          <span>58K+sold</span>
          <div aria-label="4.8 out of 5 stars"></div>
          <span>(1,420 reviews)</span>
          <span>Local Warehouse</span>
          <span>AD</span>
        </div>
      </div>`;
    const t = page('https://www.temu.com/pet-supplies-o3-320.html', temuDom);
    const tRes = t.adapter.fromPage(t.ctx)!;
    expect(tRes.source).toBe('dom');
    expectValid(tRes.items);
    expect(tRes.items[0]).toMatchObject({
      externalId: '601099888888888',
      title: 'Full Tooltip Dog Chew Toy Indestructible',
      price: { amount: 5.19, currency: 'USD' },
      listPrice: { amount: 12.99, currency: 'USD' },
      sold: { value: 58000, precision: 'approx' },
      reviews: 1420,
      rating: 4.8,
      sponsored: true,
      shop: { sellerType: 'semi_managed' },
      position: { page: 1, index: 0 },
    });

    const walmartDom = `
      <div>
        <div data-item-id="900800700">
          <a href="/ip/Cat-Fountain/900800700"><span data-automation-id="product-title">Stainless Cat Water Fountain</span></a>
          <img data-testid="productTileImage" src="https://i5.walmartimages.com/asr/cat.jpg" />
          <div data-automation-id="product-price"><span>current price Now $19.88</span></div>
          <span data-test-id="gpt-was-price-value">$29.99</span>
          <span data-testid="product-ratings" aria-label="4.7 out of 5 Stars"></span>
          <span data-testid="product-reviews" data-value="635">(635)</span>
          <span data-automation-id="seller-name">Sold by WhiskerStore</span>
          <span>Fulfilled by Walmart</span>
          <div data-testid="badgeTagComponent">Best seller</div>
          <span>200+ bought since yesterday</span>
        </div>
      </div>`;
    const w = page('https://www.walmart.com/search?q=cat+fountain', walmartDom);
    const wRes = w.adapter.fromPage(w.ctx)!;
    expect(wRes.source).toBe('dom');
    expectValid(wRes.items);
    expect(wRes.items[0]).toMatchObject({
      externalId: '900800700',
      title: 'Stainless Cat Water Fountain',
      price: { amount: 19.88, currency: 'USD' },
      listPrice: { amount: 29.99, currency: 'USD' },
      reviews: 635,
      rating: 4.7,
      recentSold: { value: 200, days: 1 },
      shop: { name: 'WhiskerStore', sellerType: 'fulfilled' },
    });
    expect(wRes.items[0]!.badges).toContain('Best seller');
  });
});

describe('mercadolibre', () => {
  it('resolves multi-country sites, currencies, and item IDs', () => {
    expect(mercadoLibreSite(new URL('https://listado.mercadolibre.com.mx/mascotas'))).toBe('MX');
    expect(mercadoLibreSite(new URL('https://lista.mercadolivre.com.br/pet-shop'))).toBe('BR');
    expect(mercadoLibreSite(new URL('https://listado.mercadolibre.com.ar/mascotas'))).toBe('AR');
    expect(mercadoLibreSite(new URL('https://listado.mercadolibre.com.co/mascotas'))).toBe('CO');
    expect(mercadoLibreSite(new URL('https://listado.mercadolibre.com.pe/mascotas'))).toBe('PE');

    expect(mercadoLibreId('https://www.mercadolibre.com.mx/croqueta/p/MLM19576848?wid=MLM3857458064')).toBe('MLM19576848');
    expect(mercadoLibreId('https://www.mercadolibre.com.mx/corral/up/MLMU3360812337#position=2')).toBe('MLMU3360812337');
    expect(mercadoLibreId('https://produto.mercadolivre.com.br/MLB-3456789012-arranhador-_JM')).toBe('MLB3456789012');
    expect(mercadoLibreId('https://articulo.mercadolibre.com.co/MCO-1234567890-juguete-_JM')).toBe('MCO1234567890');
    expect(mercadoLibreId('https://articulo.mercadolibre.com.pe/MPE-654321098-collar-_JM')).toBe('MPE654321098');
  });

  it('parses poly-card listings, capped +100mil sales, FULL shipping, official stores, and Siguiente link', () => {
    const html = `
      <ol class="ui-search-layout">
        <li class="ui-search-layout__item">
          <div class="poly-card">
            <span id="best_seller">MÁS VENDIDO</span>
            <img class="poly-component__picture" src="https://http2.mlstatic.com/croqueta.webp" />
            <a class="poly-component__title" href="https://www.mercadolibre.com.mx/croqueta/p/MLM19576848?tracking_id=abc#position=1">Croqueta Ganador 15 Kg</a>
            <span class="poly-component__seller">Ganador <svg aria-label="Tienda oficial"></svg></span>
            <span class="poly-component__review-compacted">
              <span class="polylabel-label">4.9</span>
              <span class="polylabel-label">| +100mil vendidos</span>
            </span>
            <div class="poly-component__price">
              <s class="andes-money-amount--previous"><span class="andes-money-amount__fraction">995</span></s>
              <div class="poly-price__current">
                <span class="andes-money-amount__fraction">646</span>
                <span class="andes-money-amount__cents">79</span>
              </div>
              <span class="poly-price__installments">24 meses de $39.08</span>
            </div>
            <div class="poly-component__shipping-v2"><span>Envío gratis</span><svg aria-label="Enviado por FULL"></svg></div>
          </div>
        </li>
      </ol>
      <nav class="andes-pagination">
        <span class="andes-pagination__button--current">2</span>
        <a class="andes-pagination__link" href="https://listado.mercadolibre.com.mx/mascotas_Desde_97">Siguiente</a>
      </nav>`;
    const { adapter, ctx } = page('https://listado.mercadolibre.com.mx/mascotas_Desde_49', html);
    const res = adapter.fromPage(ctx)!;
    expect(res.zone).toBe('list');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: 'MLM19576848',
      title: 'Croqueta Ganador 15 Kg',
      url: 'https://www.mercadolibre.com.mx/croqueta/p/MLM19576848',
      price: { amount: 646.79, currency: 'MXN' },
      listPrice: { amount: 995, currency: 'MXN' },
      sold: { value: 100000, precision: 'approx', capped: true },
      rating: 4.9,
      shop: { name: 'Ganador', sellerType: 'fulfilled' },
      position: { page: 2, index: 0 },
      ext: { officialStore: true, fullShipping: true, freeShipping: true },
    });
    expect(res.items[0]!.badges).toEqual(expect.arrayContaining(['MÁS VENDIDO', 'Tienda oficial', 'FULL']));
    expect(adapter.findNextPageUrl!(ctx.doc, ctx.url)).toBe('https://listado.mercadolibre.com.mx/mascotas_Desde_97');
  });

  it('builds _Desde_ next page URL when Siguiente button has empty href (m4all container pages)', () => {
    const p1Html = `
      <nav class="andes-pagination">
        <li class="andes-pagination__button andes-pagination__button--current"><a>1</a></li>
        <li class="andes-pagination__button andes-pagination__button--next">
          <a href="" class="andes-pagination__link" title="Siguiente" data-andes-pagination-control="next">Siguiente</a>
        </li>
      </nav>`;
    const { adapter, ctx: ctx1 } = page(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/_Container_m4all_NoIndex_True',
      p1Html,
    );
    expect(adapter.findNextPageUrl!(ctx1.doc, ctx1.url)).toBe(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/_Desde_49_Container_m4all_NoIndex_True',
    );

    const p2Html = `
      <nav class="andes-pagination">
        <li class="andes-pagination__button andes-pagination__button--current"><a>2</a></li>
        <li class="andes-pagination__button andes-pagination__button--next">
          <a href="" class="andes-pagination__link" title="Siguiente" data-andes-pagination-control="next">Siguiente</a>
        </li>
      </nav>`;
    const { ctx: ctx2 } = page(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/_Desde_49_Container_m4all_NoIndex_True',
      p2Html,
    );
    expect(adapter.findNextPageUrl!(ctx2.doc, ctx2.url)).toBe(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/_Desde_97_Container_m4all_NoIndex_True',
    );

    const lastHtml = `
      <nav class="andes-pagination">
        <li class="andes-pagination__button andes-pagination__button--current"><a>42</a></li>
        <li class="andes-pagination__button andes-pagination__button--next andes-pagination__button--disabled">
          <a href="" class="andes-pagination__link" title="Siguiente" aria-disabled="true">Siguiente</a>
        </li>
      </nav>`;
    const { ctx: ctxLast } = page(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/_Desde_1969_Container_m4all_NoIndex_True',
      lastHtml,
    );
    expect(adapter.findNextPageUrl!(ctxLast.doc, ctxLast.url)).toBeNull();
  });

  it('recognizes Internacional (cross-border CBT) filter state and Compra Internacional cards', () => {
    const html = `
      <aside class="ui-search-sidebar">
        <div class="ui-search-filter-highlighted">
          <span>Internacional</span>
          <button role="switch" aria-checked="true"></button>
        </div>
      </aside>
      <ol class="ui-search-layout">
        <li class="ui-search-layout__item">
          <div class="poly-card">
            <a class="poly-component__title" href="https://articulo.mercadolibre.com.mx/MLM-3988776655-organizador-especiero-cocina-_JM">Organizador Especiero Giratorio Cocina</a>
            <div class="poly-price__current"><span class="andes-money-amount__fraction">249</span></div>
            <div class="poly-component__shipping">Envío gratis · Compra Internacional</div>
          </div>
        </li>
      </ol>`;
    const { adapter, ctx } = page(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/cocina/almacenamiento-organizacion/?cbt=1',
      html,
    );
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items[0]!.badges).toContain('Compra Internacional');
    expect(res.items[0]!.ext.international).toBe(true);

    const base = 'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/cocina/almacenamiento-organizacion/';
    const toggled = toggleMercadoLibreInternationalUrl(base, true);
    expect(isMercadoLibreInternationalUrl(toggled)).toBe(true);
    expect(stripMercadoLibreClientFlags(toggled)).toBe(base);
    expect(toggleMercadoLibreInternationalUrl(toggled, false)).toBe(base);
    expect(buildMercadoLibreFallbackCbtUrl(toggled)).toBe(
      'https://listado.mercadolibre.com.mx/hogar-muebles-jardin/cocina/almacenamiento-organizacion_ShippingOrigin_10215069_NoIndex_True',
    );
  });

  it('parses detail zone on /p/ML... pages', () => {
    const html = `
      <main>
        <div class="ui-pdp-subtitle">Nuevo | +5mil vendidos</div>
        <h1 class="ui-pdp-title">Rascador Árbol Para Gato 140cm</h1>
        <div class="ui-pdp-price__second-line"><span class="andes-money-amount__fraction">89.990</span></div>
        <span class="ui-pdp-review__rating">4.8</span>
        <span class="ui-pdp-review__amount">(312)</span>
        <span class="ui-pdp-buybox__quantity__available">(15 disponibles)</span>
        <div class="ui-pdp-seller__header__title">CatShopAR</div>
      </main>`;
    const { adapter, ctx } = page('https://www.mercadolibre.com.ar/rascador-gato/p/MLA22334455', html);
    const res = adapter.fromPage(ctx)!;
    expect(res.zone).toBe('detail');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: 'MLA22334455',
      depth: 'detail',
      price: { amount: 89990, currency: 'ARS' },
      sold: { value: 5000, precision: 'approx', capped: false },
      reviews: 312,
      rating: 4.8,
      stock: 15,
      shop: { name: 'CatShopAR', sellerType: 'third_party' },
    });
  });
});

describe('4-platform competitor store URL normalization & store page extraction', () => {
  it('normalizes store URLs and bare seller IDs across Temu, Walmart, eBay, and Mercado Libre', () => {
    expect(normalizeShopInputUrl('ebay', 'ankerdirect', 'US')).toEqual({
      url: 'https://www.ebay.com/sch/i.html?_ssn=ankerdirect',
      shopKey: 'ankerdirect',
      inferredName: 'ankerdirect',
    });
    expect(normalizeShopInputUrl('ebay', 'https://www.ebay.co.uk/usr/uk_gadget_pro?_trksid=123')).toEqual({
      url: 'https://www.ebay.co.uk/sch/i.html?_ssn=uk_gadget_pro',
      shopKey: 'uk_gadget_pro',
      inferredName: 'uk_gadget_pro',
    });
    expect(normalizeShopInputUrl('walmart', 'https://www.walmart.com/global/seller/101087381')).toEqual({
      url: 'https://www.walmart.com/seller/101087381',
      shopKey: '101087381',
      inferredName: null,
    });
    expect(normalizeShopInputUrl('walmart', '101087381', 'US')).toEqual({
      url: 'https://www.walmart.com/seller/101087381',
      shopKey: '101087381',
      inferredName: 'Walmart 店铺 #101087381',
    });
    expect(normalizeShopInputUrl('mercadolibre', 'https://tienda.mercadolibre.com.mx/anker')).toEqual({
      url: 'https://listado.mercadolibre.com.mx/_Tienda_anker',
      shopKey: 'anker',
      inferredName: 'Anker',
    });
    expect(normalizeShopInputUrl('mercadolibre', '24681012', 'BR')).toEqual({
      url: 'https://lista.mercadolivre.com.br/_CustId_24681012',
      shopKey: '24681012',
      inferredName: '美客多店铺 #24681012',
    });
    expect(normalizeShopInputUrl('temu', '634418219283', 'US')).toEqual({
      url: 'https://www.temu.com/mall.html?mall_id=634418219283',
      shopKey: '634418219283',
      inferredName: 'Temu 店铺 #634418219283',
    });
    expect(normalizeShopInputUrl('temu', 'https://www.temu.com/anker-official-m-634418219283.html')).toEqual({
      url: 'https://www.temu.com/anker-official-m-634418219283.html',
      shopKey: '634418219283',
      inferredName: 'Anker Official',
    });
  });

  it('extracts eBay /str/ branded store cards and populates shop fallback', () => {
    const html = `
      <div class="str-seller-card__store-name">Anker Direct Official</div>
      <div class="str-items-grid">
        <article class="str-item-card" data-itemid="386001122334">
          <a class="str-item-card__link" href="https://www.ebay.com/itm/386001122334?hash=x">
            <img src="https://i.ebayimg.com/charger.jpg" />
            <h3 class="str-item-card__property-title">Anker 65W GaN Fast Charger</h3>
          </a>
          <span class="str-item-card__property-displayPrice">$29.99</span>
          <span>420 sold</span>
        </article>
      </div>`;
    const { adapter, ctx } = page('https://www.ebay.com/str/ankerdirect', html);
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '386001122334',
      title: 'Anker 65W GaN Fast Charger',
      price: { amount: 29.99, currency: 'USD' },
      sold: { value: 420, precision: 'exact' },
      shop: { id: 'ankerdirect', name: 'Anker Direct Official', sellerType: 'third_party' },
    });
  });

  it('extracts Walmart /seller/<id> catalog items and fills sellerInfo fallback', () => {
    const sellerNextData = {
      props: {
        pageProps: {
          initialData: {
            data: {
              sellerInfo: { catalogSellerId: '101087381', sellerDisplayName: 'Anker Direct US' },
              sellerItemStacks: [
                {
                  itemsV2: [
                    {
                      usItemId: '77001122',
                      name: 'Anker Magnetic Power Bank 10000mAh',
                      priceInfo: { currentPrice: { price: 35.99 } },
                      numberOfReviews: 195,
                      averageRating: 4.7,
                      fulfillmentBadge: 'FULFILLED_BY_WALMART',
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    };
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(sellerNextData)}</script>`;
    const { adapter, ctx } = page('https://www.walmart.com/seller/101087381', html);
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '77001122',
      price: { amount: 35.99, currency: 'USD' },
      shop: { id: '101087381', name: 'Anker Direct US', sellerType: 'fulfilled' },
    });
  });

  it('extracts Mercado Libre _Tienda_ store listings when per-card seller label is omitted', () => {
    const html = `
      <h1 class="ui-search-breadcrumb__title">Tienda oficial Anker</h1>
      <ol class="ui-search-layout">
        <li class="ui-search-layout__item">
          <div class="poly-card">
            <a class="poly-component__title" href="https://www.mercadolibre.com.mx/cargador-anker/p/MLM29988776">Cargador Anker Nano 30W</a>
            <div class="poly-price__current"><span class="andes-money-amount__fraction">399</span></div>
            <span class="poly-component__review-compacted"><span class="polylabel-label">4.9</span><span class="polylabel-label">| +1000 vendidos</span></span>
          </div>
        </li>
      </ol>`;
    const { adapter, ctx } = page('https://listado.mercadolibre.com.mx/_Tienda_anker', html);
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: 'MLM29988776',
      price: { amount: 399, currency: 'MXN' },
      sold: { value: 1000, precision: 'approx' },
      shop: { id: 'anker', name: 'Anker', sellerType: 'third_party' },
      ext: { officialStore: true },
    });
  });

  it('extracts Temu mall.html SSR rawData & /api/mall/ network items with mall attribution', () => {
    const rawData = {
      store: {
        mallInfo: { mallId: '634418219283', mallName: 'Anker Tech Mall' },
        mallGoodsList: [
          {
            goods_id: '601099776655443',
            title: 'USB-C Braided Cable 2-Pack',
            price_info: { price_str: '$6.49' },
            sales_tip: '15K+ sold',
          },
        ],
      },
    };
    const html = `<script>window.__rawData = ${JSON.stringify(rawData)};</script>`;
    const { adapter, ctx } = page('https://www.temu.com/mall.html?mall_id=634418219283', html);
    const res = adapter.fromPage(ctx)!;
    expect(res.source).toBe('ssr');
    expectValid(res.items);
    expect(res.items[0]).toMatchObject({
      externalId: '601099776655443',
      price: { amount: 6.49, currency: 'USD' },
      sold: { value: 15000, precision: 'approx' },
      shop: { id: '634418219283', name: 'Anker Tech Mall', sellerType: 'full_managed' },
    });
    expect(adapter.wantsResponse('https://www.temu.com/api/mall/goods_list')).toBe(true);
    expect(adapter.wantsResponse('https://www.temu.com/api/poppy/v1/mall_home_recommend?scene=mall_home_recommend')).toBe(false);
  });

  it('excludes Temu mall.html "Top picks for you" recommendation grid and keeps only store items', () => {
    const mallHtml = `
      <h1>Make Living</h1>
      <div class="shop-section">
        <div class="sort-bar">48 items Sort by Relevance Top sales</div>
        <div class="autoFitGoodsList">
          <div data-tooltip="goodContainer-607426367612121">
            <a href="/3pcs-sweatshirt-g-607426367612121.html"><img src="https://img.kwcdn.com/product/a.jpg" alt="3pcs Unisex Crew Neck Sweatshirts" /></a>
            <div data-tooltip="goodName-607426367612121" data-tooltip-title="3pcs Unisex Crew Neck Sweatshirts">3pcs Unisex Crew Neck Sweatshirts</div>
            <span>$16.99</span><span>1.2K+ sold</span>
          </div>
        </div>
      </div>
      <div class="recommend-section">
        <h2>Top picks for you</h2>
        <div class="autoFitGoodsList">
          <div data-tooltip="goodContainer-601101480902227">
            <a href="/leaf-blower-g-601101480902227.html"><img src="https://img.kwcdn.com/product/b.jpg" alt="High Power Leaf Blower" /></a>
            <div data-tooltip="goodName-601101480902227" data-tooltip-title="High Power Leaf Blower">High Power Leaf Blower</div>
            <span>$89.99</span><span>500 sold</span>
          </div>
        </div>
      </div>`;
    const { adapter, ctx } = page('https://www.temu.com/mall.html?mall_id=634418228181955', mallHtml);
    const res = adapter.fromPage(ctx)!;
    expectValid(res.items);
    expect(res.items.map((x) => x.externalId)).toEqual(['607426367612121']);
    expect(res.items[0]?.shop).toEqual({ id: '634418228181955', name: 'Make Living', sellerType: 'full_managed' });
  });

  it('parses Amazon Best Sellers (#gridItemRoot), Search (s-search-result), Detail (/dp/), and Seller Storefront URLs', () => {
    const bsrHtml = `
      <h1>Best Sellers in Lighting &amp; Ceiling Fans</h1>
      <div id="gridItemRoot">
        <div id="p13n-asin-index-0">
          <div data-asin="B0BDF8CVBN">
            <span class="zg-bdg-text">#1</span>
            <a href="/Under-Cabinet-Lighting/dp/B0BDF8CVBN/ref=zg_bs_g_495224_d_sccl_1">
              <img class="p13n-product-image" alt="MCGOR 10inch Under Cabinet Lighting" src="https://images-na.ssl-images-amazon.com/images/I/61x62WLGvNL._AC_UL300_.jpg" data-a-dynamic-image="{&quot;https://images-na.ssl-images-amazon.com/images/I/61x62WLGvNL._AC_UL900_.jpg&quot;:[900,600]}" />
            </a>
            <a href="/Under-Cabinet-Lighting/dp/B0BDF8CVBN"><span><div class="_cDEzb_p13n-sc-css-line-clamp-3_g3dy1">MCGOR 10inch Under Cabinet Lighting, 2 Pack Rechargeable Motion Sensor Light</div></span></a>
            <div class="a-icon-row"><a aria-label="4.6 out of 5 stars, 50,998 ratings" href="/product-reviews/B0BDF8CVBN"><span class="a-icon-alt">4.6 out of 5 stars</span><span class="a-size-small">50,998</span></a></div>
            <span class="_cDEzb_p13n-sc-price_3mJ9Z">$15.99</span>
          </div>
        </div>
      </div>
      <ul class="a-pagination"><li class="a-last"><a href="/Best-Sellers-Lighting/zgbs/hi/495224?pg=2">Next page</a></li></ul>`;
    const bsr = page('https://www.amazon.com/Best-Sellers-Lighting/zgbs/hi/495224', bsrHtml);
    const bsrRes = bsr.adapter.fromPage(bsr.ctx)!;
    expectValid(bsrRes.items);
    expect(bsrRes.items[0]).toMatchObject({
      externalId: 'B0BDF8CVBN',
      url: 'https://www.amazon.com/dp/B0BDF8CVBN',
      image: 'https://images-na.ssl-images-amazon.com/images/I/61x62WLGvNL._AC_UL900_.jpg',
      price: { amount: 15.99, currency: 'USD' },
      rating: 4.6,
      reviews: 50998,
      badges: ['BSR #1', 'Best Sellers'],
      ext: { bsrRank: 1 },
    });
    expect(bsr.adapter.findNextPageUrl!(bsr.ctx.doc, bsr.ctx.url)).toBe(
      'https://www.amazon.com/Best-Sellers-Lighting/zgbs/hi/495224?pg=2',
    );

    const searchHtml = `
      <div>
        <div data-component-type="s-search-result" data-asin="B09XYZ1234">
          <div data-cy="title-recipe"><div class="a-row a-color-secondary"><h2>Govee</h2></div><h2 aria-label="Sponsored Ad - Govee RGBIC Floor Lamp Smart Corner Light"><span>Govee RGBIC Floor Lamp Smart Corner Light</span></h2></div>
          <span class="a-price"><span class="a-offscreen">$69.99</span></span>
          <span class="a-price" data-a-strike="true"><span class="a-offscreen">$99.99</span></span>
          <span aria-label="4.7 out of 5 stars">4.7</span>
          <a href="/dp/B09XYZ1234#customerReviews"><span>(8,420)</span></a>
          <span>3K+ bought in past month</span>
          <i class="a-icon-prime"></i>
          <img class="s-image" src="https://m.media-amazon.com/images/I/71lamp._AC_UL320_.jpg" />
        </div>
      </div>`;
    const srp = page('https://www.amazon.com/s?k=floor+lamp', searchHtml);
    const srpRes = srp.adapter.fromPage(srp.ctx)!;
    expectValid(srpRes.items);
    expect(srpRes.items[0]).toMatchObject({
      externalId: 'B09XYZ1234',
      title: 'Govee RGBIC Floor Lamp Smart Corner Light',
      price: { amount: 69.99, currency: 'USD' },
      listPrice: { amount: 99.99, currency: 'USD' },
      recentSold: { value: 3000, precision: 'approx', days: 30 },
      reviews: 8420,
      rating: 4.7,
      sponsored: true,
      shop: { id: 'govee', name: 'Govee', sellerType: 'fulfilled' },
    });

    expect(normalizeShopInputUrl('amazon', 'A294P4X9EWVXLJ', 'US')).toEqual({
      url: 'https://www.amazon.com/s?me=A294P4X9EWVXLJ',
      shopKey: 'A294P4X9EWVXLJ',
      inferredName: 'Amazon 卖家 #A294P4X9EWVXLJ',
    });
  });
});
