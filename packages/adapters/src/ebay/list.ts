/**
 * eBay 列表与店铺区解析：
 * 同时兼容新版类目/搜索卡片（.su-card-container）、传统搜索结果（li.s-item / li.s-card）
 * 以及品牌店铺主页（/str/... 下的 .str-item-card），提取一口价/议价商品并自动补全店铺归属。
 */
import type { Observation } from '@radar/contracts';
import { extractShopHintFromUrl } from '../shopUrl';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, flatExt, money, rating, soldFigure, text } from '../util';

/** 逐个叶子元素匹配文本，避免相邻元素文字拼在一起（如「$7.50」+「28+ sold」→「$7.5028+ sold」）。 */
function leafMatch(card: Element, re: RegExp): RegExpMatchArray | null {
  for (const el of card.querySelectorAll('*')) {
    if (el.children.length) continue;
    const m = text(el).match(re);
    if (m) return m;
  }
  return null;
}

export function scanEbayList(ctx: PageContext): Extraction | null {
  const root =
    ctx.doc.querySelector('ul.srp-results, .srp-river-results, #srp-river-results, .str-items-grid, section.str-items-carousel') ??
    ctx.doc;
  const suCards = root.querySelectorAll('.su-card-container');
  const sCards = suCards.length ? suCards : root.querySelectorAll('li.s-item, li.s-card');
  const cards = sCards.length ? sCards : ctx.doc.querySelectorAll('.str-item-card, article[data-testid="str-item-card"]');
  if (!cards.length) return null;

  const heading = text(ctx.doc.querySelector('h1, .srp-controls__count-heading')) || null;
  const urlShopHint = extractShopHintFromUrl('ebay', ctx.url);
  const storeHeaderName =
    text(ctx.doc.querySelector('.str-seller-card__store-name, .str-header__name, .ssn-header__title')) ||
    (/^\/str\//i.test(ctx.url.pathname) ? heading : null);
  const fallbackShopName = storeHeaderName || urlShopHint.name;
  const fallbackShopId = urlShopHint.id || (fallbackShopName ? fallbackShopName.toLowerCase() : null);

  const items: Observation[] = [];
  let index = 0;

  for (const card of cards) {
    const link = card.querySelector<HTMLAnchorElement>(
      'a.su-item-card__title, a.s-item__link, a.s-card__link, a.str-item-card__link, a[href*="/itm/"]',
    );
    const href = link?.getAttribute('href') ?? (card.matches('a[href*="/itm/"]') ? (card.getAttribute('href') ?? '') : '');
    const id = href.match(/\/itm\/(?:[^/?]+\/)?(\d{9,15})/)?.[1] ?? card.getAttribute('data-listingid') ?? card.getAttribute('data-itemid');
    if (!id || id === '123456') continue;

    const title = text(
      card.querySelector('.su-item-card__title, .s-item__title, .s-card__title, .str-item-card__property-title, [role="heading"], h3'),
    )
      .replace(/^New Listing\s*/i, '')
      .replace(/Opens in a new window or tab$/i, '')
      .trim();
    if (!title || /^Shop on eBay$/i.test(title)) continue;

    const attrsEl = card.querySelector('.su-card-container__attributes');
    const attrParts = attrsEl ? [...attrsEl.querySelectorAll('span')].map(text).filter(Boolean) : [];
    const attrsText = attrParts.length ? attrParts.join(' · ') : text(attrsEl);

    const hasBids = leafMatch(card, /^\d+\s*bids?$/i) != null || /\b\d+\s*bids?\b/i.test(attrsText);
    const fixedPrice =
      leafMatch(card, /Buy It Now|or Best Offer|Sofort-Kaufen|Achat immédiat/i) != null ||
      /Buy It Now|Best Offer|Sofort-Kaufen|Achat immédiat/i.test(attrsText) ||
      !hasBids;
    const position = { page: ctx.page, index: index++ };
    if (hasBids && !fixedPrice) continue;

    const price = money(
      text(card.querySelector('.su-item-card__price, .s-item__price, .s-card__price, .str-item-card__property-displayPrice')),
      ctx.currency,
    );
    const prevPrice = money(
      text(
        card.querySelector(
          '.su-item-card__original-price, .s-item__trending-price .STRIKETHROUGH, .str-item-card__property-originalPrice, .STRIKETHROUGH',
        ),
      ),
      price?.currency ?? ctx.currency,
    );
    const soldRaw =
      leafMatch(card, /^([\d.,]+\s*[KkMm]?\+?)\s+(?:sold|verkauft|vendus?|venduti|vendidos)$/i)?.[1] ??
      attrsText.match(/(?:^|\s|·)([\d.,]+\s*[KkMm]?\+?)\s+(?:sold|verkauft|vendus?|venduti|vendidos)\b/i)?.[1];

    const badges: string[] = [];
    const badgeSource = `${attrsText} ${text(card.querySelector('.s-item__etrs-text, .s-item__subtitle'))}`;
    if (/best offer/i.test(badgeSource)) badges.push('Best Offer');
    if (/free shipping|free delivery|kostenloser versand|livraison gratuite/i.test(badgeSource)) badges.push('Free shipping');
    if (/brand new/i.test(badgeSource)) badges.push('Brand New');
    if (/pre-owned/i.test(badgeSource)) badges.push('Pre-owned');
    if (/top rated/i.test(badgeSource)) badges.push('Top Rated');

    const sellerRaw = text(card.querySelector('.s-item__seller-info-text, .su-card-container__seller-info'));
    const cardSellerName = sellerRaw.split(/\s*\(/)[0]?.trim() || null;
    const effectiveShopName = cardSellerName ?? fallbackShopName ?? null;
    const effectiveShopId = cardSellerName ?? fallbackShopId ?? null;

    const o = blankObservation(id, title);
    o.url = absUrl(href.split('?')[0], ctx.url.href);
    const img = card.querySelector(
      '.s-item__image-wrapper img, .s-card__image img, .str-item-card__image img, img[src*="ebayimg.com"], img[data-defer-src*="ebayimg.com"], img',
    );
    const rawImgSrc = [
      img?.getAttribute('src'),
      img?.getAttribute('data-defer-src'),
      img?.getAttribute('data-src'),
      img?.getAttribute('srcset')?.split(',')[0]?.trim().split(/\s+/)[0],
    ].find((u) => u && !u.startsWith('data:') && !/s_1x2\.gif|1x1/i.test(u));
    o.image = absUrl(rawImgSrc, ctx.url.href);
    o.price = price;
    o.listPrice = prevPrice && price && prevPrice.amount > price.amount ? prevPrice : null;
    o.sold = soldFigure(soldRaw);
    o.reviews = count(text(card.querySelector('.s-item__reviews-count, .s-card__reviews-count')).match(/[\d.,]+/)?.[0]);
    o.rating = rating(text(card.querySelector('.x-star-rating, .s-card__reviews')).match(/([0-5](?:[.,]\d)?)\s*out of 5/i)?.[1]);
    o.sponsored =
      leafMatch(card, /^(?:Sponsored|Gesponsert|Sponsorisé)$/i) != null ||
      /\b(?:Sponsored|Gesponsert|Sponsorisé)\b/i.test(attrsText);
    o.shop = { id: effectiveShopId, name: effectiveShopName, sellerType: 'third_party' };
    o.categoryPath = heading;
    o.badges = badges;
    const watchers = count(
      leafMatch(card, /^([\d.,]+)\s+watching$/i)?.[1] ?? attrsText.match(/\b([\d.,]+)\s+watching\b/i)?.[1],
    );
    o.ext = flatExt({
      watchers,
      listingType: hasBids ? 'auction_bin' : 'fixed_price',
      freeShipping: badges.includes('Free shipping'),
    });
    o.position = position;
    items.push(o);
  }
  return items.length ? { source: 'dom', zone: 'list', items } : null;
}
