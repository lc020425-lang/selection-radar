/** eBay 单品详情页解析区域（/itm/... 页面标题、价格、累计销量与店铺）。 */
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, money, rating, soldFigure, str, text } from '../util';

export function scanEbayDetail(ctx: PageContext): Extraction | null {
  const id = ctx.url.pathname.match(/\/itm\/(?:[^/?]+\/)?(\d{9,15})/)?.[1];
  if (!id) return null;
  const title = text(ctx.doc.querySelector('.x-item-title__mainTitle, h1.it-ttl, main h1'));
  if (!title) return null;

  const o = blankObservation(id, title);
  o.depth = 'detail';
  o.url = `${ctx.url.origin}/itm/${id}`;
  const img = ctx.doc.querySelector('.ux-image-carousel-item.active img, .ux-image-magnify__image--original, #icImg');
  o.image = absUrl(img?.getAttribute('src'), ctx.url.href);
  o.price = money(text(ctx.doc.querySelector('.x-price-primary, #prcIsum')), ctx.currency);

  const qtyText = text(ctx.doc.querySelector('.d-quantity__availability, .x-quantity__availability'));
  o.sold = soldFigure(qtyText.match(/([\d.,]+\+?)\s+(?:sold|verkauft|vendus?|venduti|vendidos)/i)?.[1]);
  o.stock = count(qtyText.match(/(\d+)\s+available/i)?.[1]);
  o.reviews = count(text(ctx.doc.querySelector('.x-sellercard-atf__info__about-seller')).match(/([\d.,]+)/)?.[1]);
  o.rating = rating(text(ctx.doc.querySelector('.ux-summary__start--rating')));
  const seller = str(text(ctx.doc.querySelector('.x-sellercard-atf__info__about-seller a span')));
  o.shop = { id: seller, name: seller, sellerType: 'third_party' };
  return { source: 'dom', zone: 'detail', items: [o] };
}
