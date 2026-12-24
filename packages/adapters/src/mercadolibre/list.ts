/** Mercado Libre 列表与店铺区解析（poly-card、ui-search 卡片与官方旗舰店/卖家主页卡片）。 */
import type { Money, Observation, SellerType } from '@radar/contracts';
import { minorUnits, roundTo } from '@radar/domain';
import { extractShopHintFromUrl } from '../shopUrl';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, flatExt, rating, soldFigure, str, text } from '../util';
import { cleanMercadoLibreUrl, mercadoLibreId } from './meta';

export function readAndesMoney(root: Element | null | undefined, currency: string): Money | null {
  if (!root) return null;
  const fractionEl = root.querySelector('.andes-money-amount__fraction');
  if (!fractionEl) return null;
  const intDigits = text(fractionEl).replace(/[^\d]/g, '');
  if (!intDigits) return null;
  const centsEl = root.querySelector('.andes-money-amount__cents');
  const centsDigits = centsEl ? text(centsEl).replace(/[^\d]/g, '').slice(0, 2) : '';
  const digits = minorUnits(currency);
  const amount =
    digits === 0 || !centsDigits
      ? Number(intDigits)
      : roundTo(Number(`${intDigits}.${centsDigits.padEnd(2, '0')}`), digits);
  return Number.isFinite(amount) && amount > 0 ? { amount, currency } : null;
}

function cleanBadges(nodes: NodeListOf<Element>): string[] {
  const skip = /% ?off|descuento|desconto/i;
  const out: string[] = [];
  for (const n of nodes) {
    const v = text(n);
    if (!v || skip.test(v) || out.includes(v)) continue;
    out.push(v);
  }
  return out.slice(0, 15);
}

export function scanMercadoLibreList(ctx: PageContext): Extraction | null {
  const searchItems = ctx.doc.querySelectorAll('li.ui-search-layout__item');
  const cards = searchItems.length ? searchItems : ctx.doc.querySelectorAll('.poly-card, div.ui-search-result');
  if (!cards.length) return null;
  const currentBtn = text(ctx.doc.querySelector('.andes-pagination__button--current'));
  const page = /^\d+$/.test(currentBtn) ? Math.max(1, Number(currentBtn)) : ctx.page;

  const urlHint = extractShopHintFromUrl('mercadolibre', ctx.url);
  const isOfficialStoreUrl = /_Tienda_|^tienda\./i.test(`${ctx.url.hostname}${ctx.url.pathname}`);
  const isStorePage = Boolean(urlHint.id);
  const storeHeaderName = isStorePage
    ? text(
        ctx.doc.querySelector(
          '.store-header__title, .ui-search-seller-info__title, .official-store-header__title, .ui-search-breadcrumb__title, h1',
        ),
      )
        .replace(/^(?:Tienda oficial|Loja oficial)\s+/i, '')
        .trim() || null
    : null;
  const fallbackShopName = storeHeaderName ?? urlHint.name;
  const fallbackShopId = urlHint.id;

  const isInternationalFilterActive =
    /_ShippingOrigin_10215069\b|[?&](?:cbt|international)=1\b/i.test(ctx.url.href) ||
    [...ctx.doc.querySelectorAll('.andes-tag, .ui-search-applied-filters a')].some((el) => /internacional/i.test(text(el))) ||
    [...ctx.doc.querySelectorAll('aside [aria-checked="true"], aside input[type="checkbox"]:checked')].some((el) => {
      const box = el.closest('a, label, li, div');
      const labelTxt = text(box);
      return /\binternacional\b/i.test(labelTxt) && !/env[íi]o local|nacional/i.test(labelTxt);
    });

  const items: Observation[] = [];
  let index = 0;
  for (const card of cards) {
    const link = card.querySelector<HTMLAnchorElement>('a.poly-component__title, a.ui-search-link, a[href*="/ML"]');
    const href = link?.getAttribute('href') ?? '';
    const id = mercadoLibreId(href) ?? str(card.querySelector('[data-item-id]')?.getAttribute('data-item-id'));
    const title = text(link) || text(card.querySelector('h2, h3'));
    const position = { page, index: index++ };
    if (!id || !title) continue;

    const reviewBox = card.querySelector('.poly-component__review-compacted, .poly-component__review-compact, .ui-search-reviews');
    const reviewLabels = reviewBox ? [...reviewBox.querySelectorAll('.polylabel-label, span')].map(text).filter(Boolean) : [];
    const soldLabel = reviewLabels.find((l) => /vendid/i.test(l)) ?? text(card).match(/([+|]?\s*[\d.,]+\s*(?:mil|[KkMm])?\+?\s*vendidos?)/i)?.[1];
    const ratingLabel = reviewLabels.find((l) => /^[0-5](?:[.,]\d)?$/.test(l));

    const shippingEl = card.querySelector('.poly-component__shipping-v2, .poly-component__shipping, .ui-search-item__group--shipping');
    const shippingText = text(shippingEl);
    const isFull =
      Boolean(shippingEl?.querySelector('svg[aria-label*="FULL" i], [aria-label*="FULL" i]')) || /\bfull\b/i.test(shippingText);
    const isOfficial =
      isOfficialStoreUrl ||
      Boolean(
        card.querySelector(
          '.poly-component__seller svg[aria-label*="Tienda oficial" i], .poly-component__seller [aria-label*="Tienda oficial" i], .poly-component__seller [aria-label*="Loja oficial" i]',
        ),
      );
    const cardSellerName = text(card.querySelector('.poly-component__seller, .ui-search-official-store-label'))
      .replace(/^(?:Por|Vendido por)\s+/i, '')
      .trim();
    const effectiveSellerName = cardSellerName || fallbackShopName || null;
    const effectiveSellerId = fallbackShopId ?? null;
    const st: SellerType = isFull ? 'fulfilled' : 'third_party';

    const price = readAndesMoney(card.querySelector('.poly-price__current, .ui-search-price__second-line'), ctx.currency);
    const prevPrice = readAndesMoney(
      card.querySelector('.poly-price__previous, .andes-money-amount--previous'),
      ctx.currency,
    );
    const img = card.querySelector('img.poly-component__picture, img.ui-search-result-image__element, img');
    const badges = cleanBadges(
      card.querySelectorAll('#best_seller, .poly-component__poly-label span, .poly-component__label, .poly-label, .ui-search-item__highlight-label'),
    );
    if (isOfficial && !badges.some((b) => /oficial/i.test(b))) badges.push('Tienda oficial');
    if (isFull && !badges.some((b) => /full/i.test(b))) badges.push('FULL');

    const cardText = text(card);
    const isInternational =
      isInternationalFilterActive ||
      Boolean(
        card.querySelector(
          '[aria-label*="Internacional" i], [aria-label*="Compra internacional" i], [class*="cbt" i], .poly-component__cbt, .ui-search-item__cbt',
        ),
      ) ||
      /\bcompra internacional\b|enviado desde (?:china|el extranjero)|\benv[íi]o internacional\b/i.test(cardText) ||
      /\binternacional\b/i.test(shippingText);
    if (isInternational && !badges.some((b) => /internacional/i.test(b))) badges.push('Compra Internacional');

    const sponsored = Boolean(card.querySelector('[class*="advertising"], [aria-label*="Patrocinado" i]')) || /\bPatrocinado\b/i.test(cardText);

    const o = blankObservation(id, title);
    o.url = cleanMercadoLibreUrl(href, ctx.url.href);
    o.image = absUrl(img?.getAttribute('data-src') ?? img?.getAttribute('src'), ctx.url.href);
    o.price = price;
    o.listPrice = prevPrice && price && prevPrice.amount > price.amount ? prevPrice : null;
    o.sold = soldFigure(soldLabel?.replace(/^[|\s]+/, ''));
    o.rating = rating(ratingLabel);
    o.sponsored = sponsored;
    o.shop =
      effectiveSellerId || effectiveSellerName || isFull || isOfficial
        ? { id: effectiveSellerId, name: effectiveSellerName, sellerType: st }
        : null;
    o.badges = badges;
    o.ext = flatExt({
      officialStore: isOfficial,
      fullShipping: isFull,
      international: isInternational,
      freeShipping: /env[íi]o gratis|frete gr[áa]tis|lleg[ae] gratis/i.test(shippingText),
      installments: text(card.querySelector('.poly-price__installments')) || null,
    });
    o.position = position;
    items.push(o);
  }
  return items.length ? { source: 'dom', zone: 'list', items } : null;
}
