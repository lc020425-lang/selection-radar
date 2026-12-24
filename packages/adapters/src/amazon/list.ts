/**
 * Amazon 列表与榜单解析：
 * 1) 官方实时销量榜 Best Sellers / New Releases / Movers & Shakers（/zgbs/、/gp/bestsellers/ 的 #gridItemRoot 卡片）
 * 2) 搜索结果页、分类筛选页与第三方卖家店铺页（/s?k=...、/s?me=... 的 s-search-result 卡片）
 */
import type { Observation, SellerType } from '@radar/contracts';
import { parseCount } from '@radar/domain';
import { extractShopHintFromUrl } from '../shopUrl';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, flatExt, money, rating, str, text } from '../util';
import { amazonAsin, amazonProductUrl } from './meta';

function pickAmazonImage(img: Element | null | undefined, baseHref: string): string | null {
  if (!img) return null;
  const dynRaw = img.getAttribute('data-a-dynamic-image');
  if (dynRaw) {
    try {
      const parsed = JSON.parse(dynRaw) as Record<string, [number, number]>;
      const best = Object.entries(parsed).sort((a, b) => (b[1]?.[0] ?? 0) - (a[1]?.[0] ?? 0))[0]?.[0];
      const u = absUrl(best, baseHref);
      if (u) return u;
    } catch {
      /* ignore malformed dynamic image json */
    }
  }
  const srcset = img.getAttribute('srcset')?.trim();
  if (srcset) {
    const parts = srcset
      .split(',')
      .map((s) => s.trim().split(/\s+/)[0])
      .filter((u): u is string => typeof u === 'string' && u.length > 0 && !u.startsWith('data:'));
    const hiRes = parts.at(-1);
    const u = absUrl(hiRes, baseHref);
    if (u) return u;
  }
  for (const attr of ['src', 'data-old-hires', 'data-src']) {
    const v = img.getAttribute(attr)?.trim();
    if (v && !v.startsWith('data:') && !/grey-pixel|transparent-pixel|1x1/i.test(v)) {
      const u = absUrl(v, baseHref);
      if (u) return u;
    }
  }
  return null;
}

function parseMonthlyBought(rawText: string): Observation['recentSold'] {
  const m =
    rawText.match(/\b([\d.,]+\s*[KkMm]?\+?)\s+bought in past month\b/i) ??
    rawText.match(/\b([\d.,]+\s*[KkMm]?\+?)\s+(?:comprados? el mes pasado|Mal im letzten Monat gekauft|achetés? au cours du mois dernier)\b/i);
  if (!m?.[1]) return null;
  const parsed = parseCount(m[1]);
  if (!parsed || parsed.value <= 0) return null;
  return {
    value: parsed.value,
    precision: 'approx',
    days: 30,
    raw: m[0].slice(0, 120),
  };
}

function scanBestSellersGrid(ctx: PageContext): Observation[] {
  const roots = ctx.doc.querySelectorAll('#gridItemRoot');
  const cards = roots.length ? roots : ctx.doc.querySelectorAll('div.zg-grid-general-faceout, div[id^="p13n-asin-index-"]');
  if (!cards.length) return [];

  const heading =
    text(ctx.doc.querySelector('h1._cDEzb_card-title_2sYgw, h1.a-size-large, h1'))
      .replace(/^Best Sellers in\s+/i, '')
      .trim() || null;
  const items: Observation[] = [];
  const seen = new Set<string>();
  let index = 0;

  for (const card of cards) {
    const asinHolder = card.matches('[data-asin]') ? card : card.querySelector('[data-asin]');
    const dpLink = card.querySelector<HTMLAnchorElement>('a[href*="/dp/"], a[href*="/gp/product/"]');
    const asin = amazonAsin(asinHolder?.getAttribute('data-asin')) ?? amazonAsin(dpLink?.getAttribute('href'));
    if (!asin || seen.has(asin)) continue;
    seen.add(asin);

    const img = card.querySelector('img.p13n-product-image, img.a-dynamic-image, img');
    const clampTitle = text(
      card.querySelector(
        '[class*="p13n-sc-css-line-clamp"], .p13n-sc-truncate-desktop-type2, .p13n-sc-truncated, a[href*="/dp/"] span div',
      ),
    );
    const title = clampTitle || str(img?.getAttribute('alt')) || '';
    const position = { page: ctx.page, index: index++ };
    if (!title) continue;

    const priceText =
      text(card.querySelector('[class*="_p13n-sc-price_"], .p13n-sc-price, .a-color-price span, .a-color-price')) ||
      text(card.querySelector('.a-price .a-offscreen'));
    const price = money(priceText, ctx.currency);

    const reviewLink = card.querySelector<HTMLAnchorElement>('a[href*="/product-reviews/"], .a-icon-row a[aria-label]');
    const reviewAria = reviewLink?.getAttribute('aria-label') ?? '';
    const ratingVal =
      rating(reviewAria.match(/([0-5](?:[.,]\d)?)\s*(?:out of 5|von 5|de 5|sur 5)/i)?.[1]) ??
      rating(text(card.querySelector('.a-icon-alt')).match(/([0-5](?:[.,]\d)?)/)?.[1]);
    const reviewsCount =
      count(reviewAria.match(/stars?,?\s*([\d.,]+)\s*ratings?/i)?.[1]) ??
      count(text(card.querySelector('.a-icon-row .a-size-small, a[href*="/product-reviews/"] span')));

    const rankBadge = text(card.querySelector('.zg-bdg-text'));
    const badges: string[] = ['Best Sellers'];
    if (rankBadge) badges.unshift(`BSR ${rankBadge}`);

    const o = blankObservation(asin, title);
    o.url = amazonProductUrl(asin, ctx.url);
    o.image = pickAmazonImage(img, ctx.url.href);
    o.price = price;
    o.reviews = reviewsCount;
    o.rating = ratingVal;
    o.recentSold = parseMonthlyBought(text(card));
    o.categoryPath = heading;
    o.badges = badges;
    o.ext = flatExt({ bsrRank: rankBadge ? Number(rankBadge.replace(/[^\d]/g, '')) || null : null });
    o.position = position;
    items.push(o);
  }

  return items;
}

function scanSearchCards(ctx: PageContext): Observation[] {
  const rawCards = ctx.doc.querySelectorAll(
    'div[data-component-type="s-search-result"][data-asin], div.s-result-item[data-asin]',
  );
  if (!rawCards.length) return [];

  const urlHint = extractShopHintFromUrl('amazon', ctx.url);
  const heading = text(ctx.doc.querySelector('span.a-color-state.a-text-bold, h1')).replace(/^["“]|["”]$/g, '').trim() || null;
  const items: Observation[] = [];
  const seen = new Set<string>();
  let index = 0;

  for (const card of rawCards) {
    const asin = amazonAsin(card.getAttribute('data-asin'));
    if (!asin || seen.has(asin)) continue;
    seen.add(asin);

    const h2 = card.querySelector('h2[aria-label]') ?? card.querySelector('[data-cy="title-recipe"] a h2, h2 a, h2');
    const rawTitle =
      str(h2?.getAttribute('aria-label')) ??
      (text(card.querySelector('[data-cy="title-recipe"] a h2 span, h2[aria-label] span, h2 a span')) || text(h2) || null);
    const title = rawTitle?.replace(/^Sponsored\s+Ad\s*[-–—:]\s*/i, '').trim() ?? '';
    const position = { page: ctx.page, index: index++ };
    if (!title) continue;

    const currentPriceEl = card.querySelector('.a-price:not([data-a-strike="true"]) .a-offscreen');
    const whole = text(card.querySelector('.a-price:not([data-a-strike="true"]) .a-price-whole')).replace(/[^\d]/g, '');
    const frac = text(card.querySelector('.a-price:not([data-a-strike="true"]) .a-price-fraction')).replace(/[^\d]/g, '');
    const fallbackPriceStr = whole ? `${whole}.${(frac || '00').slice(0, 2)}` : null;
    const price = money(text(currentPriceEl) || fallbackPriceStr, ctx.currency);
    const prevPrice = money(text(card.querySelector('.a-price[data-a-strike="true"] .a-offscreen')), price?.currency ?? ctx.currency);

    const starText =
      card.querySelector('[aria-label*="out of 5 stars" i], [aria-label*="von 5 Sternen" i], [aria-label*="de 5 estrellas" i]')?.getAttribute('aria-label') ??
      text(card.querySelector('.a-icon-alt'));
    const ratingVal = rating(starText?.match(/([0-5](?:[.,]\d)?)/)?.[1]);

    const reviewEl = card.querySelector(
      'a[href*="#customerReviews"] span, a[href*="/product-reviews/"] span, [aria-label$="ratings" i], [aria-label$="bewertungen" i], [data-cy="reviews-block"] span.s-underline-text',
    );
    const reviewRaw = (reviewEl?.getAttribute('aria-label') || text(reviewEl)).replace(/[()]/g, '').trim();
    const reviewsCount = /^\d[\d.,]*[KkMm]?$/.test(reviewRaw) || /ratings|bewertungen/i.test(reviewRaw) ? count(reviewRaw) : null;

    const cardText = text(card);
    const recentSold = parseMonthlyBought(cardText);
    const isPrime = Boolean(card.querySelector('i.a-icon-prime, [aria-label*="Prime" i]'));
    const sponsored =
      card.classList.contains('AdHolder') ||
      Boolean(card.querySelector('[data-component-type="sp-sponsored-result"], .puis-sponsored-label-text')) ||
      /^Sponsored\s+Ad\b/i.test(rawTitle ?? '');

    const brandText = text(card.querySelector('[data-cy="title-recipe"] .a-row.a-color-secondary h2, h5.s-line-clamp-1 span')) || null;
    const shopName = brandText || urlHint.name || null;
    const shopId = urlHint.id || (brandText ? brandText.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null);
    const isAmzSelf = /^amazon\b|^amazon basics\b/i.test(shopName ?? '');
    const st: SellerType = isAmzSelf ? 'platform' : isPrime ? 'fulfilled' : 'third_party';

    const badges: string[] = [];
    for (const b of ["Best Seller", "Amazon's Choice", 'Overall Pick', 'Limited time deal', 'Small Business']) {
      if (new RegExp(b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(cardText)) badges.push(b);
    }
    if (isPrime) badges.push('Prime');

    const img = card.querySelector('img.s-image, img');
    const o = blankObservation(asin, title);
    o.url = amazonProductUrl(asin, ctx.url);
    o.image = pickAmazonImage(img, ctx.url.href);
    o.price = price;
    o.listPrice = prevPrice && price && prevPrice.amount > price.amount ? prevPrice : null;
    o.recentSold = recentSold;
    o.reviews = reviewsCount;
    o.rating = ratingVal;
    o.sponsored = sponsored;
    o.shop = shopId || shopName || isPrime ? { id: shopId, name: shopName, sellerType: st } : null;
    o.categoryPath = heading;
    o.badges = badges;
    o.ext = flatExt({ prime: isPrime, monthlyBought: recentSold?.value ?? null });
    o.position = position;
    items.push(o);
  }

  return items;
}

export function scanAmazonList(ctx: PageContext): Extraction | null {
  const bsrItems = scanBestSellersGrid(ctx);
  if (bsrItems.length) return { source: 'dom', zone: 'list', items: bsrItems };

  const searchItems = scanSearchCards(ctx);
  if (searchItems.length) return { source: 'dom', zone: 'list', items: searchItems };

  return null;
}
