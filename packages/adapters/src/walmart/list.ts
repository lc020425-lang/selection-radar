/** Walmart 列表与卖家店铺区解析（类目页 / 搜索页 / /seller/<id> 店铺页：__NEXT_DATA__ + /orchestra/ 接口 + DOM 卡片兜底）。 */
import type { Observation, SellerType } from '@radar/contracts';
import { parseCount } from '@radar/domain';
import { extractShopHintFromUrl } from '../shopUrl';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, first, flatExt, get, isObj, money, num, rating, str, text, type Json } from '../util';
import { walmartProductUrl } from './meta';

export function badgeTexts(raw: Json): string[] {
  const out: string[] = [];
  for (const path of ['badges.flags', 'badges.tags', 'badges.groups', 'socialProofBadges']) {
    const arr = get(raw, path);
    if (!Array.isArray(arr)) continue;
    for (const b of arr) {
      const t = str(get(b, 'text')) ?? str(get(b, 'key'));
      if (t) out.push(t);
      const members = get(b, 'members');
      if (Array.isArray(members)) {
        for (const m of members) {
          const mt = str(get(m, 'text'));
          if (mt) out.push(mt);
        }
      }
    }
  }
  return [...new Set(out)].slice(0, 20);
}

export function normalizeWalmartItem(raw: unknown, ctx: PageContext): Observation | null {
  if (!isObj(raw) || raw.__typename === 'TileTakeOverProductPlaceholder') return null;
  const id = str(first(raw.usItemId, raw.id));
  const title = str(first(raw.name, raw.title));
  if (!id || !title || !/^\d{4,20}$/.test(id)) return null;

  const badges = badgeTexts(raw);
  const priceInfo = raw.priceInfo as Json | undefined;
  const current = first<number | string>(
    num(get(priceInfo, 'currentPrice.price')),
    str(get(priceInfo, 'currentPrice.priceString')),
    str(priceInfo?.linePrice),
    num(raw.price),
  );
  const was = first<number | string>(num(get(priceInfo, 'wasPrice.price')), str(get(priceInfo, 'wasPrice.priceString')));
  const sellerName = str(raw.sellerName) ?? '';
  const isPlatform = /^walmart(?:\.com)?$/i.test(sellerName);
  const isWfs =
    badges.some((b) => /fulfilled by walmart|wfs/i.test(b)) ||
    raw.fulfillmentBadge === 'FULFILLED_BY_WALMART' ||
    raw.fulfillmentType === 'FC';
  const st: SellerType = isPlatform ? 'platform' : isWfs ? 'fulfilled' : 'third_party';

  const boughtBadge = badges.find((b) => /bought/i.test(b));
  const bought = boughtBadge ? parseCount(boughtBadge) : null;
  const cartBadge = badges.find((b) => /cart/i.test(b));

  const o = blankObservation(id, title);
  o.url = walmartProductUrl(str(raw.canonicalUrl) ?? id);
  o.image = absUrl(str(first(get(raw, 'imageInfo.thumbnailUrl'), raw.image)), 'https://www.walmart.com');
  o.price = money(current, ctx.currency);
  const listPrice = money(was, ctx.currency);
  o.listPrice = listPrice && o.price && listPrice.amount > o.price.amount ? listPrice : null;
  o.recentSold = bought
    ? {
        value: bought.value,
        precision: bought.approx ? 'approx' : 'exact',
        days: /yesterday|24 hours|today/i.test(boughtBadge!) ? 1 : /week/i.test(boughtBadge!) ? 7 : /month/i.test(boughtBadge!) ? 30 : 1,
        raw: boughtBadge!.slice(0, 120),
      }
    : null;
  o.reviews = count(raw.numberOfReviews);
  o.rating = rating(raw.averageRating);
  o.sponsored = Boolean(raw.isSponsoredFlag || raw.sponsoredProduct);
  o.shop = { id: str(first(raw.sellerId, raw.catalogSellerId)) ?? (isPlatform ? 'walmart' : null), name: sellerName || null, sellerType: st };
  o.badges = badges;
  o.stock = raw.availabilityStatusV2 && get(raw, 'availabilityStatusV2.value') === 'OUT_OF_STOCK' ? 0 : null;
  o.ext = flatExt({ inCarts: cartBadge ? (parseCount(cartBadge)?.value ?? null) : null, fulfillment: st });
  return o;
}

/** 找出主结果列表：兼容搜索/类目 itemStacks 与卖家主页 sellerItemStacks / contentLayout.modules。 */
function mainStack(json: unknown): unknown[] | null {
  const stacks: unknown[][] = [];
  const visit = (node: unknown, depth: number) => {
    if (!isObj(node) || depth > 9) return;
    for (const stackKey of ['itemStacks', 'sellerItemStacks']) {
      const arr = node[stackKey];
      if (Array.isArray(arr)) {
        for (const s of arr) {
          const items = get(s, 'itemsV2') ?? get(s, 'items');
          if (Array.isArray(items)) stacks.push(items);
        }
      }
    }
    if (Array.isArray(node.modules)) {
      for (const m of node.modules) {
        const cfgItems = get(m, 'configs.products') ?? get(m, 'configs.itemsV2') ?? get(m, 'configs.items');
        if (Array.isArray(cfgItems)) stacks.push(cfgItems);
        if (isObj(m)) visit(m, depth + 1);
      }
    }
    for (const key of ['props', 'pageProps', 'initialData', 'searchResult', 'data', 'search', 'contentLayout', 'sellerCatalog', 'configs']) {
      if (isObj(node[key])) visit(node[key], depth + 1);
    }
  };
  visit(json, 0);
  if (!stacks.length) return null;
  return stacks.reduce((a, b) => (b.length > a.length ? b : a));
}

function extractWalmartSellerMeta(json: unknown, ctx: PageContext): { id: string | null; name: string | null } {
  const urlHint = extractShopHintFromUrl('walmart', ctx.url);
  let jsonId: string | null = null;
  let jsonName: string | null = null;
  if (isObj(json)) {
    const info = first(
      get(json, 'props.pageProps.initialData.data.sellerInfo'),
      get(json, 'props.pageProps.initialData.data.sellerDetails'),
      get(json, 'props.pageProps.initialData.sellerInfo'),
      get(json, 'data.sellerInfo'),
    );
    if (isObj(info)) {
      jsonId = str(first(info.catalogSellerId, info.sellerId));
      jsonName = str(first(info.sellerDisplayName, info.sellerName, info.name));
    }
  }
  const isSellerPage = /\/(?:global\/)?seller\//i.test(ctx.url.pathname);
  const headerName = isSellerPage
    ? text(ctx.doc.querySelector('[data-testid="seller-name-heading"], [data-automation-id="seller-name"], h1')) || null
    : null;
  return {
    id: jsonId ?? urlHint.id,
    name: jsonName ?? headerName ?? urlHint.name,
  };
}

function applyShopFallback(o: Observation, fallback: { id: string | null; name: string | null }) {
  if (!fallback.id && !fallback.name) return;
  if (!o.shop) {
    o.shop = { id: fallback.id, name: fallback.name, sellerType: 'third_party' };
    return;
  }
  if (!o.shop.id && fallback.id && o.shop.sellerType !== 'platform') o.shop.id = fallback.id;
  if (!o.shop.name && fallback.name && o.shop.sellerType !== 'platform') {
    o.shop.name = fallback.name;
    if (!o.shop.sellerType) o.shop.sellerType = 'third_party';
  }
}

function readWalmartDomPrice(card: Element): string | null {
  for (const s of card.querySelectorAll('span')) {
    const t = text(s);
    if (/current price/i.test(t)) return t;
  }
  const meta = card.querySelector('[itemprop="price"]')?.getAttribute('content');
  if (meta) return `$${meta}`;
  return (
    text(card.querySelector('[data-test-id="gpt-price-flex-container"], [data-automation-id="product-price"], [data-testid="price-wrap"]')) ||
    null
  );
}

function scanDomCards(ctx: PageContext, fallbackShop: { id: string | null; name: string | null }): Observation[] {
  const out: Observation[] = [];
  let index = 0;
  for (const card of ctx.doc.querySelectorAll('[data-item-id]')) {
    const id = card.getAttribute('data-item-id');
    const link = card.querySelector<HTMLAnchorElement>('a[link-identifier], a[href*="/ip/"]');
    if (!id || !link) continue;
    const t = text(card);
    const title =
      text(card.querySelector('[data-automation-id="product-title"], [data-testid="product-title"]')) ||
      text(link) ||
      card.querySelector('img')?.getAttribute('alt') ||
      '';
    if (!title) continue;

    const ratingEl = card.querySelector('[data-testid="product-ratings"]');
    const reviewEl = card.querySelector('[data-testid="product-reviews"]');
    const sellerEl = card.querySelector('[data-testid="seller-name"], [data-testid="seller-name-link"], [data-automation-id="seller-name"]');
    const wasEl = card.querySelector('[data-test-id="gpt-was-price-value"]');
    const fulfillmentText = text(card.querySelector('[data-testid="gpt-fulfillment-badges-container"], [data-testid="fulfillment-badge"]'));
    const sellerName = (
      text(sellerEl).replace(/^Sold by\s+/i, '') ||
      t.match(/Sold by\s+([A-Za-z0-9 .,&'_-]{2,40}?)(?=\s+(?:Fulfilled|Best seller|Sponsored|\d+[KkMm]?\+?\s*bought)|$)/i)?.[1] ||
      ''
    ).trim();
    const badges = [...new Set([...card.querySelectorAll('[data-testid="badgeTagComponent"]')].map(text).filter(Boolean))];
    const isPlatform = /^walmart(?:\.com)?$/i.test(sellerName);
    const isWfs = /fulfilled by walmart|\bwfs\b/i.test(`${fulfillmentText} ${badges.join(' ')} ${t}`);
    const st: SellerType | null = isPlatform ? 'platform' : isWfs ? 'fulfilled' : sellerName ? 'third_party' : null;
    const boughtText = badges.find((b) => /bought/i.test(b)) ?? t.match(/([\d.,]+\s*[KkMm]?\+?\s*bought\s+(?:since yesterday|in the last [a-z0-9 ]+))/i)?.[1];
    const bought = boughtText ? parseCount(boughtText) : null;

    const o = blankObservation(id, title);
    o.url = walmartProductUrl(link.getAttribute('href') ?? id);
    const img = card.querySelector('img[data-testid="productTileImage"], img');
    o.image = absUrl(img?.getAttribute('src'), 'https://www.walmart.com');
    const priceRaw = readWalmartDomPrice(card) ?? t.match(/\$\d[\d,]*\.\d{2}/)?.[0];
    o.price = money(priceRaw?.match(/current price\s*(?:now\s*)?(\$[\d.,]+)/i)?.[1] ?? priceRaw, ctx.currency);
    const wasPrice = money(text(wasEl) || priceRaw?.match(/\bwas\s*(\$[\d.,]+)/i)?.[1], ctx.currency);
    o.listPrice = wasPrice && o.price && wasPrice.amount > o.price.amount ? wasPrice : null;
    o.recentSold = bought
      ? {
          value: bought.value,
          precision: bought.approx ? 'approx' : 'exact',
          days: /yesterday|24 hours|today/i.test(boughtText!) ? 1 : /week/i.test(boughtText!) ? 7 : /month/i.test(boughtText!) ? 30 : 1,
          raw: boughtText!.slice(0, 120),
        }
      : null;
    o.reviews = count(reviewEl?.getAttribute('data-value') ?? (text(reviewEl) || t.match(/([\d,]+)\s*reviews?/i)?.[1]));
    o.rating = rating(ratingEl?.getAttribute('aria-label') ?? (text(ratingEl) || t.match(/([0-5](?:\.\d)?)\s*(?:stars?\s*)?out of 5/i)?.[1]));
    o.sponsored = /\bSponsored\b/i.test(t);
    o.shop = sellerName || st ? { id: isPlatform ? 'walmart' : null, name: sellerName || null, sellerType: st } : null;
    applyShopFallback(o, fallbackShop);
    o.badges = badges;
    o.ext = flatExt({ fulfillmentText: fulfillmentText || null });
    o.position = { page: ctx.page, index: index++ };
    out.push(o);
  }
  return out;
}

export function wantsWalmartResponse(url: string): boolean {
  return url.includes('/orchestra/');
}

export function walmartFromNetwork(_url: string, json: unknown, ctx: PageContext): Extraction | null {
  const stack = mainStack(json);
  if (!stack) return null;
  const fallbackShop = extractWalmartSellerMeta(json, ctx);
  const items = stack
    .map((r) => {
      const o = normalizeWalmartItem(r, ctx);
      if (o) applyShopFallback(o, fallbackShop);
      return o;
    })
    .filter((o): o is Observation => o != null);
  return items.length ? { source: 'api', zone: 'list', items } : null;
}

export function scanWalmartList(ctx: PageContext): Extraction | null {
  let parsedJson: unknown = null;
  const script = ctx.doc.getElementById('__NEXT_DATA__');
  if (script?.textContent) {
    try {
      parsedJson = JSON.parse(script.textContent);
      const stack = mainStack(parsedJson);
      if (stack) {
        const fallbackShop = extractWalmartSellerMeta(parsedJson, ctx);
        const items: Observation[] = [];
        let index = 0;
        for (const raw of stack) {
          const o = normalizeWalmartItem(raw, ctx);
          if (!o) continue;
          applyShopFallback(o, fallbackShop);
          o.position = { page: ctx.page, index: index++ };
          items.push(o);
        }
        if (items.length) return { source: 'ssr', zone: 'list', items };
      }
    } catch {
      /* fall through to DOM */
    }
  }
  const fallbackShop = extractWalmartSellerMeta(parsedJson, ctx);
  const cards = scanDomCards(ctx, fallbackShop);
  return cards.length ? { source: 'dom', zone: 'list', items: cards } : null;
}
