/** Mercado Libre 单品详情页解析区域（/p/ML... 或 articulo.mercadolibre...）。 */
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, flatExt, rating, soldFigure, text } from '../util';
import { readAndesMoney } from './list';
import { cleanMercadoLibreUrl, mercadoLibreId } from './meta';

export function scanMercadoLibreDetail(ctx: PageContext): Extraction | null {
  if (/^listado\./i.test(ctx.url.hostname)) return null;
  const id =
    mercadoLibreId(ctx.url.href) ??
    mercadoLibreId(ctx.doc.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href);
  const title = text(ctx.doc.querySelector('h1.ui-pdp-title'));
  if (!id || !title) return null;

  const subtitle = text(ctx.doc.querySelector('.ui-pdp-subtitle'));
  const isFull = Boolean(ctx.doc.querySelector('[aria-label*="FULL" i], .ui-pdp-media__title-icons [class*="full"]'));
  const seller = text(ctx.doc.querySelector('.ui-pdp-seller__header__title, .ui-seller-data-header__title'));
  const img = ctx.doc.querySelector('.ui-pdp-gallery__figure img, img.ui-pdp-image');

  const o = blankObservation(id, title);
  o.depth = 'detail';
  o.url = cleanMercadoLibreUrl(ctx.url.href, ctx.url.href);
  o.image = absUrl(img?.getAttribute('src'), ctx.url.href);
  o.price = readAndesMoney(ctx.doc.querySelector('.ui-pdp-price__second-line'), ctx.currency);
  const prev = readAndesMoney(ctx.doc.querySelector('.ui-pdp-price__original-value'), ctx.currency);
  o.listPrice = prev && o.price && prev.amount > o.price.amount ? prev : null;
  o.sold = soldFigure(subtitle.match(/([+]?\s*[\d.,]+\s*(?:mil|[KkMm])?\+?)\s*vendidos?/i)?.[1]);
  o.reviews = count(text(ctx.doc.querySelector('.ui-pdp-review__amount')));
  o.rating = rating(text(ctx.doc.querySelector('.ui-pdp-review__rating')));
  o.stock = count(text(ctx.doc.querySelector('.ui-pdp-buybox__quantity__available')));
  o.shop = { id: null, name: seller || null, sellerType: isFull ? 'fulfilled' : 'third_party' };
  o.ext = flatExt({ fullShipping: isFull });
  return { source: 'dom', zone: 'detail', items: [o] };
}
