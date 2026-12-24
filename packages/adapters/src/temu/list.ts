/** Temu 列表与店铺（Mall）区解析（搜索页 / 类目榜 / mall.html 店铺页：API 响应 + SSR rawData + React Fiber + DOM 卡片兜底）。 */
import type { Observation, SellerType } from '@radar/contracts';
import { extractShopHintFromUrl } from '../shopUrl';
import type { Extraction, PageContext } from '../types';
import {
  absUrl,
  blankObservation,
  count,
  first,
  flatExt,
  get,
  isObj,
  money,
  moneyFromMinor,
  rating,
  soldFigure,
  str,
  text,
  type Json,
} from '../util';
import { temuProductUrl } from './meta';

function sellerType(g: Json): SellerType {
  const tags = (get(g, 'tagsInfo.titleHeaderTags') ?? get(g, 'tags_info.title_header_tags')) as unknown;
  if (Array.isArray(tags) && tags.some((t) => /本地仓|local/i.test(String(get(t, 'text') ?? '')))) return 'semi_managed';
  const wh = first(g.ware_house_type, g.warehouseType, g.warehouse_type);
  if (typeof wh === 'string' && /local|semi/i.test(wh)) return 'semi_managed';
  return 'full_managed';
}

function readTemuTextList(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parts: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const s = String(entry).trim();
      if (s) parts.push(s);
    } else if (isObj(entry)) {
      const s = str(first(entry.text, entry.txt, entry.content));
      if (s) parts.push(s);
    }
  }
  return parts.length ? parts.join(' ').trim() : null;
}

export function normalizeTemuGoods(raw: unknown, ctx: PageContext): Observation | null {
  const g = (isObj(raw) && (raw.data ?? raw.goods ?? raw.goodsInfo ?? raw.goods_info)) || raw;
  if (!isObj(g)) return null;
  const id = str(first(g.goodsId, g.goods_id, g.goodsIdStr, g.goods_id_str));
  const title = str(first(g.title, g.goodsName, g.goods_name));
  if (!id || !/^\d{6,22}$/.test(id) || !title) return null;

  const priceInfo = (g.priceInfo ?? g.price_info) as Json | undefined;
  const currency = str(priceInfo?.currency)?.toUpperCase() ?? ctx.currency;
  const rawPriceText = first(priceInfo?.priceText, priceInfo?.price_text, priceInfo?.split_price_text);
  const priceText = Array.isArray(rawPriceText) ? (rawPriceText as unknown[]).join('') : str(rawPriceText);
  const price = first(
    money(first(priceInfo?.priceStr, priceInfo?.price_str, priceText, priceInfo?.price_schema), currency),
    moneyFromMinor(first(priceInfo?.price, g.minOnSalePrice, g.min_on_sale_price), currency),
  );
  const listPrice = first(
    money(first(priceInfo?.marketPriceStr, priceInfo?.market_price_str), currency),
    moneyFromMinor(first(priceInfo?.marketPrice, priceInfo?.market_price), currency),
  );

  const salesTip = str(
    first(
      g.salesTip,
      g.sales_tip,
      readTemuTextList(g.salesTipText),
      readTemuTextList(g.sales_tip_text_list),
      g.salesNum,
      g.sales_num,
    ),
  );
  const exactSold = typeof g.soldQuantity === 'number' ? g.soldQuantity : typeof g.sold_quantity === 'number' ? g.sold_quantity : null;
  const sold = exactSold != null ? soldFigure(exactSold, { forceExact: true }) : soldFigure(salesTip);

  const adTags = first(get(g, 'tagsInfo.adTags'), get(g, 'tags_info.ad_tags'));
  const sponsored = (Array.isArray(adTags) && adTags.length > 0) || Boolean(g.adType || g.ad_type || g.isAd || g.is_ad);
  const mallId = str(first(g.mallId, g.mall_id));

  const o = blankObservation(id, title);
  o.url = temuProductUrl(id, ctx.url, g.seoLinkUrl, g.seo_link_url, g.linkUrl, g.link_url);
  o.image = absUrl(
    str(first(g.hdThumbUrl, g.hd_thumb_url, g.thumbUrl, g.thumb_url, g.imageUrl, g.image_url, get(g, 'image.url'), get(g, 'gallery.0.url'))),
    ctx.url.href,
  );
  o.price = price;
  o.listPrice = listPrice && price && listPrice.amount > price.amount ? listPrice : null;
  o.sold = sold;
  o.reviews = count(
    first(
      get(g, 'comment.commentNumTips'),
      get(g, 'comment.comment_num_tips'),
      get(g, 'comment.commentNum'),
      get(g, 'comment.comment_num'),
      g.reviewNum,
      g.review_num,
    ),
  );
  o.rating = rating(
    first(
      get(g, 'comment.goodsScore'),
      get(g, 'comment.goods_score'),
      g.goodsScore,
      g.goods_score,
    ),
  );
  o.sponsored = sponsored;
  o.shop = mallId ? { id: mallId, name: str(first(g.mallName, g.mall_name)), sellerType: sellerType(g) } : null;
  o.ext = flatExt({ salesTip });
  return o;
}

export function wantsTemuResponse(url: string): boolean {
  if (/mall_home_recommend|homepage_recommend|explore_interests|more_to_love|scene=mall_home_recommend/i.test(url)) {
    return false;
  }
  return /\/api\/(?:poppy|bg(?:-[a-z0-9-]+)?|mall|oak)\//i.test(url);
}

function extractTemuMallMeta(ctx: PageContext, rawData?: unknown): { id: string | null; name: string | null } {
  const urlHint = extractShopHintFromUrl('temu', ctx.url);
  let rawId: string | null = null;
  let rawName: string | null = null;
  if (isObj(rawData)) {
    const mall = first(
      get(rawData, 'store.mallInfo'),
      get(rawData, 'store.mall_info'),
      get(rawData, 'store.mall'),
      get(rawData, 'store.mallDetailInfoData'),
      get(rawData, 'result.data.mall_info'),
      get(rawData, 'result.mall_info'),
    );
    if (isObj(mall)) {
      rawId = str(first(mall.mallId, mall.mall_id));
      rawName = str(first(mall.mallName, mall.mall_name));
    }
  }
  const isMallPage = Boolean(urlHint.id) || /\/mall\.html/i.test(ctx.url.pathname);
  const domName = isMallPage
    ? text(ctx.doc.querySelector('[data-tooltip^="mallName"], [class*="mallName"], h1'))
        .replace(/\s*\|\s*Temu.*$/i, '')
        .trim() || null
    : null;
  return {
    id: rawId ?? urlHint.id,
    name: rawName ?? domName ?? urlHint.name,
  };
}

function applyTemuShopFallback(o: Observation, fallback: { id: string | null; name: string | null }) {
  if (!fallback.id && !fallback.name) return;
  if (!o.shop) {
    o.shop = { id: fallback.id, name: fallback.name, sellerType: 'full_managed' };
    return;
  }
  if (!o.shop.id && fallback.id) o.shop.id = fallback.id;
  if (!o.shop.name && fallback.name) o.shop.name = fallback.name;
}

export function temuFromNetwork(url: string, json: unknown, ctx: PageContext): Extraction | null {
  const urlMallId = extractShopHintFromUrl('temu', ctx.url).id;
  if (urlMallId && /mall_home_recommend|homepage_recommend|explore_interests|more_to_love|scene=mall_home_recommend/i.test(url)) {
    return null;
  }
  const list = first(
    get(json, 'result.data.goods_list'),
    get(json, 'result.data.goodsList'),
    get(json, 'result.data.mall_goods_list'),
    get(json, 'result.data.data.goods_list'),
    get(json, 'result.data.data.goodsList'),
    get(json, 'result.data.item_list'),
    get(json, 'result.goods_list'),
    get(json, 'result.goodsList'),
    get(json, 'result.mall_goods_list'),
    get(json, 'result.item_list'),
    get(json, 'data.goods_list'),
    get(json, 'data.goodsList'),
    get(json, 'goods_list'),
    get(json, 'goodsList'),
  );
  if (!Array.isArray(list) || !list.length) return null;
  const fallback = extractTemuMallMeta(ctx, json);
  const items: Observation[] = [];
  for (const g of list) {
    const o = normalizeTemuGoods(g, ctx);
    if (!o) continue;
    // 店铺页严格隔离：丢弃底部「猜你喜欢/推荐流」里其他店铺的商品，防止污染本店铺数据
    if (urlMallId && o.shop?.id && o.shop.id !== urlMallId) continue;
    applyTemuShopFallback(o, fallback);
    items.push(o);
  }
  return items.length ? { source: 'api', zone: 'list', items } : null;
}

const LIST_CONTAINERS = ['.js-search-goodsList', '.js-category-goodsList', '.js-mall-goodsList', '.autoFitGoodsList', '.autoFitList'];

function fiberOf(el: Element): unknown {
  const key = Object.getOwnPropertyNames(el).find((k) => k.startsWith('__reactFiber$'));
  return key ? (el as unknown as Record<string, unknown>)[key] : null;
}

function findFiberGoodsList(doc: Document): unknown[] | null {
  let best: unknown[] | null = null;
  for (const sel of LIST_CONTAINERS) {
    for (const el of doc.querySelectorAll(sel)) {
      let fiber = fiberOf(el) as Json | null;
      for (let depth = 0; fiber && depth < 25; depth++, fiber = fiber.return as Json | null) {
        const props = (fiber.memoizedProps ?? fiber.pendingProps) as Json | undefined;
        if (!props) continue;
        for (const arr of [
          props.goodsList,
          props.datasource,
          props.dataSource,
          get(props, 'data.goodsList'),
          get(props, 'store.categoryStore.goodsList'),
          get(props, 'store.mallStore.goodsList'),
        ]) {
          if (Array.isArray(arr) && arr.length > (best?.length ?? 0)) best = arr;
        }
      }
    }
    if (best) break;
  }
  return best;
}

/** 从脚本文本中括号配对提取完整 JSON 对象，避免非贪婪正则遇到字符串内 "};" 提前截断。 */
function extractBalancedJsonObject(txt: string, startIdx: number): string | null {
  const open = txt.indexOf('{', startIdx);
  if (open < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < txt.length; i++) {
    const ch = txt[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return txt.slice(open, i + 1);
    }
  }
  return null;
}

function readRawDataFromPage(ctx: PageContext): unknown {
  const winRaw = get(ctx.win, 'rawData') ?? get(ctx.win, '__rawData');
  if (isObj(winRaw)) return winRaw;
  for (const s of ctx.doc.querySelectorAll('script')) {
    const txt = s.textContent ?? '';
    if (!txt.includes('rawData') || (!txt.includes('goods_list') && !txt.includes('goodsList'))) continue;
    const assign = txt.match(/window\.__?rawData\s*=\s*/);
    if (!assign || assign.index == null) continue;
    const jsonSlice = extractBalancedJsonObject(txt, assign.index + assign[0].length);
    if (jsonSlice) {
      try {
        return JSON.parse(jsonSlice);
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

const SKIP_RAW_KEYS = /recommend|related|guess|explore|more_to_love|similar|recent|history/i;

function isGoodsLikeArray(val: unknown): val is unknown[] {
  if (!Array.isArray(val) || val.length < 3) return false;
  const sample = val.find((x) => isObj(x));
  if (!isObj(sample)) return false;
  const inner = (sample.data ?? sample.goods ?? sample.goodsInfo ?? sample.goods_info ?? sample) as unknown;
  if (!isObj(inner)) return false;
  const id = str(first(inner.goodsId, inner.goods_id, inner.goodsIdStr, inner.goods_id_str));
  const title = str(first(inner.title, inner.goodsName, inner.goods_name));
  return Boolean(id && /^\d{6,22}$/.test(id) && title);
}

function findRawDataGoodsList(rawData: unknown): unknown[] | null {
  if (!isObj(rawData)) return null;
  const candidates = [
    get(rawData, 'store.goodsList'),
    get(rawData, 'store.goods_list'),
    get(rawData, 'store.optGoodsList'),
    get(rawData, 'store.categoryStore.goodsList'),
    get(rawData, 'store.mallGoodsList'),
    get(rawData, 'store.mallStore.goodsList'),
    get(rawData, 'store.data.goods_list'),
    get(rawData, 'store.data.goodsList'),
    get(rawData, 'store.mainList.goodsList'),
    get(rawData, 'store.pageData.goodsList'),
  ];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length > 0) return c;
  }
  let best: unknown[] | null = null;
  const walk = (node: unknown, depth: number) => {
    if (depth > 5 || !node || typeof node !== 'object') return;
    if (isGoodsLikeArray(node)) {
      if (!best || node.length > best.length) best = node;
      return;
    }
    if (Array.isArray(node)) return;
    for (const [k, v] of Object.entries(node as Json)) {
      if (SKIP_RAW_KEYS.test(k)) continue;
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(rawData.store ?? rawData, 0);
  return best;
}

function pickTemuCardImage(card: Element, baseHref: string): string | null {
  const candidates: string[] = [];
  for (const img of card.querySelectorAll('img')) {
    const cls = (img.getAttribute('class') || '').toLowerCase();
    const w = Number(img.getAttribute('width') || 0);
    const h = Number(img.getAttribute('height') || 0);
    if ((w > 0 && w <= 28) || (h > 0 && h <= 28) || /icon|avatar|flag|star/i.test(cls)) continue;
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'data-original']) {
      const v = img.getAttribute(attr)?.trim();
      if (v && !v.startsWith('data:') && !/1x1|blank|placeholder/i.test(v)) candidates.push(v);
    }
    const srcset = img.getAttribute('srcset')?.trim();
    if (srcset) {
      const firstSrc = srcset.split(',')[0]?.trim().split(/\s+/)[0];
      if (firstSrc && !firstSrc.startsWith('data:')) candidates.push(firstSrc);
    }
  }
  for (const bgEl of card.querySelectorAll('[style*="background-image"]')) {
    const st = bgEl.getAttribute('style') || '';
    const m = st.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
    if (m?.[1]) candidates.push(m[1]);
  }
  const preferred = candidates.find((u) => /kwcdn\.com\/product\//i.test(u)) ?? candidates.find((u) => /kwcdn\.com/i.test(u)) ?? candidates[0];
  return absUrl(preferred, baseHref);
}

const RECOMMEND_HEADING_RE =
  /top picks for you|explore your interests|more to love|you may also like|recommended for you|similar items|related items|customers also|为您推荐|猜你喜欢|精选推荐/i;
const SHOP_LIST_HEADING_RE = /\b\d+\s*items?\b|sort by|relevance|top sales|most recent|全部商品|综合排序|销量/i;

function findSectionHeadingText(container: Element): string {
  let cur: Element | null = container;
  for (let depth = 0; depth < 6 && cur; depth++) {
    let prev = cur.previousElementSibling;
    while (prev) {
      const t = text(prev);
      if (t && t.length <= 160) return t;
      prev = prev.previousElementSibling;
    }
    cur = cur.parentElement;
  }
  return '';
}

function selectTargetDomCards(ctx: PageContext, isMallPage: boolean): Element[] {
  const cardSelector = '[data-tooltip^="goodContainer-"]';
  const fallbackSelector = '[class*="goodsItem"], [class*="GoodsItem"]';

  if (isMallPage) {
    const lists = [...ctx.doc.querySelectorAll('.js-mall-goodsList, .autoFitGoodsList, .autoFitList')].filter(
      (el) => el.querySelectorAll(cardSelector).length > 0 || el.querySelectorAll(fallbackSelector).length > 0,
    );
    if (lists.length > 0) {
      const annotated = lists.map((el) => ({ el, heading: findSectionHeadingText(el) }));
      // 1) 优先选中明确带有店铺商品数/排序栏（如 "48 items · Sort by Relevance"）的主商品列表容器
      const explicitShopLists = annotated.filter(
        (x) => !RECOMMEND_HEADING_RE.test(x.heading) && SHOP_LIST_HEADING_RE.test(x.heading),
      );
      const chosen =
        explicitShopLists.length > 0
          ? explicitShopLists
          : annotated.filter((x) => !RECOMMEND_HEADING_RE.test(x.heading)).slice(0, 1);

      if (chosen.length > 0) {
        const picked: Element[] = [];
        for (const { el } of chosen) {
          const tc = [...el.querySelectorAll(cardSelector)];
          picked.push(...(tc.length ? tc : [...el.querySelectorAll(fallbackSelector)]));
        }
        return picked;
      }
      // 如果所有列表容器都明确是「Top picks for you / 猜你喜欢」推荐区，返回空，绝不把推荐商品塞进店铺
      return [];
    }
  }

  const tooltipCards = [...ctx.doc.querySelectorAll(cardSelector)];
  return tooltipCards.length ? tooltipCards : [...ctx.doc.querySelectorAll(fallbackSelector)];
}

function scanDomCards(ctx: PageContext, fallbackShop: { id: string | null; name: string | null }): Observation[] {
  const out: Observation[] = [];
  let index = 0;
  const heading = text(ctx.doc.querySelector('h1')) || null;
  const isMallPage = Boolean(fallbackShop.id) || /\/mall\.html/i.test(ctx.url.pathname);
  const cards = selectTargetDomCards(ctx, isMallPage);
  const seenIds = new Set<string>();

  for (const card of cards) {
    // 店铺页跳过底部「猜你喜欢/推荐区」内的商品卡片
    if (isMallPage && card.closest('[class*="recommend" i], [data-scene*="recommend" i]')) continue;
    const a = card.querySelector<HTMLAnchorElement>('a[href*="-g-"], a[href*="goods_id="]');
    const href = a?.getAttribute('href') ?? '';
    const id =
      card.getAttribute('data-tooltip')?.match(/goodContainer-(\d+)/)?.[1] ??
      href.match(/-g-(\d+)\.html/i)?.[1] ??
      href.match(/[?&]goods_id=(\d+)/i)?.[1];
    if (!id || !a || seenIds.has(id)) continue;
    seenIds.add(id);

    const nameEl = card.querySelector('[data-tooltip^="goodName-"]');
    const img = card.querySelector('img[alt], img');
    const cardText = text(card);
    const rawTitle =
      str(nameEl?.getAttribute('data-tooltip-title')) ??
      str(card.getAttribute('data-tooltip-title')) ??
      (text(card.querySelector('h3, h2')) || null) ??
      str(img?.getAttribute('alt')) ??
      cardText.slice(0, 200);
    const title = rawTitle?.replace(/\s*Open in new tab\.?$/i, '').trim();
    if (!title) continue;

    const priceToken = cardText.match(/(?:MX\$|CA\$|AU\$|R\$|[$€£₩¥])\s?[\d.,]+|[\d.,]+\s?[€£₩]/)?.[0];
    const origToken = cardText.match(/Original price[^$€£₩¥0-9]{0,16}((?:MX\$|CA\$|AU\$|R\$|[$€£₩¥])?\s?[\d.,]+)/i)?.[1];
    const starEl = card.querySelector('[aria-label*="star" i], [aria-label*="rating" i]');
    const badges = ['Top pick', 'Local Warehouse', 'Flash sale'].filter((b) => new RegExp(b, 'i').test(cardText));
    const bestSelling = cardText.match(/BEST-SELLING ITEM[^.]{0,50}/i)?.[0];
    if (bestSelling) badges.push(bestSelling.trim());
    const isLocal = /Local Warehouse|本地仓/i.test(cardText);

    const o = blankObservation(id, title);
    o.url = temuProductUrl(id, ctx.url, href);
    o.image = pickTemuCardImage(card, ctx.url.href);
    o.price = money(priceToken, ctx.currency);
    const listPrice = money(origToken, o.price?.currency ?? ctx.currency);
    o.listPrice = listPrice && o.price && listPrice.amount > o.price.amount ? listPrice : null;
    o.sold = soldFigure(cardText.match(/([\d.,]+\s*[KkMm万만]?\+?)\s*(?:sold|已售|판매|vendidos)/i)?.[0]);
    o.reviews = count(cardText.match(/([\d.,]+)\s*reviews?/i)?.[1]);
    o.rating = rating(starEl?.getAttribute('aria-label'));
    o.sponsored =
      [...card.querySelectorAll('span, div')].some((el) => el.children.length === 0 && /^AD$/.test(text(el))) ||
      /(?:^|\s)AD(?:\s|$)/.test(cardText.slice(0, 140));
    o.shop = {
      id: fallbackShop.id,
      name: fallbackShop.name,
      sellerType: isLocal ? 'semi_managed' : 'full_managed',
    };
    o.categoryPath = heading;
    o.badges = badges;
    o.position = { page: 1, index: index++ };
    out.push(o);
  }
  return out;
}

export function scanTemuList(ctx: PageContext): Extraction | null {
  if (/-g-\d+\.html|\/goods\.html/i.test(ctx.url.pathname)) return null;
  const rawData = readRawDataFromPage(ctx);
  const fallbackShop = extractTemuMallMeta(ctx, rawData);
  const urlMallId = extractShopHintFromUrl('temu', ctx.url).id;

  const list = findFiberGoodsList(ctx.doc);
  if (list) {
    const items: Observation[] = [];
    list.forEach((raw, index) => {
      const o = normalizeTemuGoods(raw, ctx);
      if (!o) return;
      if (urlMallId && o.shop?.id && o.shop.id !== urlMallId) return;
      applyTemuShopFallback(o, fallbackShop);
      o.position = { page: 1, index };
      items.push(o);
    });
    if (items.length) return { source: 'fiber', zone: 'list', items };
  }

  const ssrList = findRawDataGoodsList(rawData);
  if (ssrList) {
    const items: Observation[] = [];
    ssrList.forEach((raw, index) => {
      const o = normalizeTemuGoods(raw, ctx);
      if (!o) return;
      if (urlMallId && o.shop?.id && o.shop.id !== urlMallId) return;
      applyTemuShopFallback(o, fallbackShop);
      o.position = { page: 1, index };
      items.push(o);
    });
    if (items.length) return { source: 'ssr', zone: 'list', items };
  }

  const cards = scanDomCards(ctx, fallbackShop);
  return cards.length ? { source: 'dom', zone: 'list', items: cards } : null;
}
